/**
 * The DNS load-distribution simulation.
 *
 * RTB Fabric advertises a Route53 record set of healthy server IPs. Clients
 * resolve it, cache the answer for the TTL, and spread load across the IPs they
 * got. Two control loops at very different timescales decide where traffic
 * lands — and getting that separation right is the whole point:
 *
 *   FAST (ms–~1s): an overloaded server sheds with RSTs; the client immediately
 *   reconnects to ANOTHER IP already in its cached set. This smooths hot spots,
 *   but only within the capacity that is both advertised AND cached right now.
 *
 *   SLOW (minutes): health detection (check interval × consecutive-fail
 *   threshold) + the DNS publish interval + per-client TTL expiry + server boot.
 *   This is the only loop that grows the healthy-and-cached capacity.
 *
 * So TTL is a failover lever (how fast clients leave a dead IP), not a scale-out
 * lever (how fast new capacity absorbs a surge). The model carries traffic as
 * piecewise-constant rates and solves the fast loop to a fixed point inside each
 * rebalance; the slow loop is the explicit discrete-event dynamics.
 *
 * Between the record set and the clients sits the delivery tier, which decides
 * how much of the record set one answer carries and who shares it: the zone
 * answering each query itself, an intermediary replaying one cached answer to
 * everybody, or a DNS load balancer handing out the one pool it filled from a
 * lookup of its own. A partial answer is harmless while every client draws its
 * own; once clients share one, the capacity they reach is whatever it names.
 *
 * And an answer only steers NEW connections. A client's pool keeps the
 * connections it already has, so its traffic follows the answers it held over
 * the trailing keep-alive window rather than jumping to the latest one — which
 * blurs a shared answer across the servers of the last few, and equally slows
 * how fast any DNS change (failover aside) reaches traffic.
 */

import { EventQueue, type ScheduledEvent } from '../../engine/eventQueue';
import { Rng } from '../../engine/rng';
import { type DnsGauges, DnsMetricsCollector, type DnsRates } from './metrics';
import type {
  DnsClientView,
  DnsControlView,
  DnsDeliveryView,
  DnsFlowView,
  DnsPooledIp,
  DnsServerView,
  DnsSimulationConfig,
  ServerState,
} from './types';

/** Periodic rebalance/ramp/warm-up tick (ms). Bounds the rate field's staleness. */
const TICK_MS = 1000;
/** Water-filling iterations for the fast (RST re-pick) loop. */
const WATERFILL_ITERS = 8;
const EPS = 1e-6;
/** TTL multiplier for connection-/JVM-pinned cohorts — effectively never re-resolve. */
const PINNED_TTL_MULT = 1e6;
/** A down server's tile lingers this long past TTL so the board stays bounded. */
const DOWN_CLEANUP_PAD_MS = 5000;
/** How soon after a shared answer expires its clients come back for the next one. */
const UPSTREAM_LAG_MS = 2000;
/** Offset of the delivery tier's random stream from the model's own (see deliveryRng). */
const DELIVERY_SEED_OFFSET = 0x5eed;

let nextServerId = 1;
let nextCohortId = 1;

class FabricServer {
  id = nextServerId++;
  state: ServerState = 'booting';
  /** Nominal capacity (req/s) once fully warmed. */
  fullCapacity: number;
  /** Boot duration for this server (ms). */
  bootMs: number;
  bornAt = 0;
  /** Sim time it became healthy (for the warm-up ramp); negative = pre-warmed. */
  healthyAt = -1;
  consecFails = 0;
  consecPasses = 0;
  healthCheckHealthy = false;
  inDnsRecordSet = false;
  /** This server is a replacement for a failed one (cost/accounting flavor). */
  isReplacement = false;
  // Runtime, refreshed each rebalance:
  assignedRate = 0;
  servedRate = 0;
  shedRate = 0;
  overloaded = false;

  constructor(fullCapacity: number, bootMs: number) {
    this.fullCapacity = fullCapacity;
    this.bootMs = bootMs;
  }
}

/** An answer a cohort resolved, and when it replaced the one before. */
interface HeldAnswer {
  since: number;
  set: number[];
}

class ClientCohort {
  id = nextCohortId++;
  /** Share of total offered load. */
  weight: number;
  /** Connection-/JVM-pinned: ignores TTL for the run. */
  pinned: boolean;
  /** 'eks' = a cluster behind a shared CoreDNS cache; 'direct' = ordinary client. */
  kind: 'direct' | 'eks';
  /** TTL multiplier (1 normally, huge if pinned). */
  ttlMult: number;
  /**
   * Where this cohort falls in the non-EDNS ordering (0..1): it is truncated
   * while the configured non-EDNS fraction is above this, so the knob moves
   * the same cohorts in and out rather than re-rolling the population.
   */
  truncationRank: number;
  /** The answer DNS last gave this cohort. */
  cachedSet: number[] = [];
  /**
   * The answers this cohort has held, oldest first, each with the time it took
   * over; the last one is cachedSet. Only as far back as its connections can
   * still reflect (the keep-alive window) is kept.
   */
  held: HeldAnswer[] = [];
  reResolveEvent: ScheduledEvent | null = null;
  /** Sim time of the last re-resolution (drives the lookup flash); negative = never. */
  lastResolvedAt = -1e9;
  // Runtime, refreshed each rebalance:
  offeredRate = 0;
  servedRate = 0;
  staleRate = 0;
  unavailRate = 0;

  constructor(weight: number, pinned: boolean, kind: 'direct' | 'eks', truncationRank: number) {
    this.weight = weight;
    this.pinned = pinned;
    this.kind = kind;
    this.ttlMult = pinned ? PINNED_TTL_MULT : 1;
    this.truncationRank = truncationRank;
  }
}

export class DnsSimulation {
  now = 0;
  readonly rng: Rng;
  /**
   * The delivery tier's own random stream (which records an answer carries, the
   * order they come in, which pool a query lands on). Kept apart from `rng` so
   * turning delivery features on never perturbs the fleet and traffic draws —
   * two sims that differ only in delivery see the same servers and cohorts.
   */
  private readonly deliveryRng: Rng;
  readonly queue = new EventQueue();
  readonly metrics = new DnsMetricsCollector();
  cfg: DnsSimulationConfig;

  servers: FabricServer[] = [];
  cohorts: ClientCohort[] = [];
  /** The live Route53 record set clients resolve against. */
  advertised: number[] = [];
  /** RTB Fabric's Lambda is failing open — advertising all servers (none healthy). */
  failOpen = false;

  // The delivery tier.
  /** The answer the intermediary (cache or load balancer) is handing out, in the order it holds it. */
  private heldAnswer: number[] = [];
  private heldUntil = -Infinity;
  /** Sim time of the intermediary's last trip to the source; negative = never. */
  private lastRefreshAt = -1e9;
  /** Serving servers with traffic aimed at them (refreshed each rebalance). */
  private inUse = 0;

  // Traffic pulse (manual surge multiplier).
  pulseFactor = 1;
  pulseUntil = 0;
  private pulseEndEvent: ScheduledEvent | null = null;

  /** The current piecewise-constant rate field (req/s). */
  private rates: DnsRates = {
    offered: 0,
    served: 0,
    shed: 0,
    staleHit: 0,
    capacityShortfall: 0,
    staleUnavailable: 0,
    provisioned: 0,
    reachable: 0,
  };
  /** Fleet demand ÷ serving capacity (for autoscale + banners). */
  private fleetUtil = 0;
  private desiredCount: number;
  private lastScaleAt = -Infinity;

  // Condition edge-detection / log throttling.
  private degradedWas = false;
  private lastLogAt: Record<string, number> = {};

  constructor(cfg: DnsSimulationConfig) {
    this.cfg = cfg;
    this.rng = new Rng(cfg.seed);
    this.deliveryRng = new Rng(cfg.seed + DELIVERY_SEED_OFFSET);
    this.desiredCount = cfg.servers.count;

    // Pre-warmed steady state: the fleet is up and fully warmed at t0.
    for (let i = 0; i < cfg.servers.count; i++) {
      const s = new FabricServer(this.jitterCapacity(), this.jitterBoot());
      s.state = 'healthy';
      s.healthyAt = -cfg.servers.warmupMs; // already past the ramp → full capacity
      s.healthCheckHealthy = true;
      this.servers.push(s);
    }
    // Clients already resolved and connected at t0. With connections kept
    // alive, "already connected" means a pool that reflects the answers of the
    // last keep-alive window — so the cohorts' lookups are replayed across that
    // window first, and the run opens in steady state rather than with every
    // pool sitting on a single answer.
    this.now = -this.poolWarmUpMs();
    for (let i = 0; i < cfg.clients.cohorts; i++) this.cohorts.push(this.makeCohort());
    this.applyAdvertised(this.healthyCandidates(), false);
    for (const c of this.cohorts) {
      this.adopt(c, this.answerFor(c));
      // Stagger first expiry across [0, effective TTL] so caches never expire in lockstep.
      const ttl = this.effectiveTtlMs(c);
      const offset = this.rng.next() * Math.min(ttl, cfg.dns.ttlMs);
      const wait = this.boundByUpstream(c, Math.max(100, offset));
      c.reResolveEvent = this.queue.schedule(this.now + wait, () => this.resolveCohort(c));
    }
    // Only re-resolutions are queued so far: run the ones that fall before t0.
    while (this.queue.peekTime() < 0) {
      this.now = this.queue.peekTime();
      let ev: ScheduledEvent | null;
      while ((ev = this.queue.popDue(this.now)) !== null) ev.fire();
    }
    this.now = 0;

    this.scheduleTick();
    this.scheduleLambda();
    this.rebalance();
  }

  // -- Time --------------------------------------------------------------------

  /** Advance the simulation by dt virtual milliseconds. */
  step(dtMs: number): void {
    if (dtMs <= 0) return;
    const target = this.now + dtMs;
    let guard = 0;
    while (this.now < target - 1e-9 && guard++ < 1_000_000) {
      const next = Math.min(target, this.queue.peekTime(), this.metrics.nextBoundary());
      const seg = next - this.now;
      if (seg > 0) {
        // Rate field is constant over [now, next): integrate analytically.
        this.metrics.accumulate(seg, this.rates);
        this.now = next;
        this.metrics.advance(this.now, this.gauges());
      }
      let fired = false;
      let ev: ScheduledEvent | null;
      while ((ev = this.queue.popDue(this.now)) !== null) {
        ev.fire();
        fired = true;
      }
      if (fired) this.rebalance();
    }
    this.detectConditions();
  }

  /**
   * Multiply offered load by `factor` for `durationMs` of sim time. The end is a
   * scheduled event (an exact sim-time boundary) so the pulse window — and thus
   * availability — is identical no matter how coarsely step() advances.
   */
  triggerPulse(factor: number, durationMs: number): void {
    this.pulseFactor = factor;
    this.pulseUntil = this.now + durationMs;
    if (this.pulseEndEvent) this.pulseEndEvent.active = false;
    this.pulseEndEvent = this.queue.schedule(this.pulseUntil, () => {
      this.pulseFactor = 1;
      this.pulseEndEvent = null;
      this.metrics.log(this.now, 'info', 'Traffic pulse ended');
      // The rebalance after this event batch (in step) refreshes the rate field.
    });
    this.metrics.log(this.now, 'warn', `Traffic pulse: ${factor}× for ${(durationMs / 1000).toFixed(0)}s`);
    this.rebalance();
  }

  /** Live rate-shape change (traffic knobs): the next rebalance reads cfg. */
  applyTraffic(): void {
    this.rebalance();
  }

  /** Live structural change: reconcile cohort and baseline server counts. */
  applyStructure(): void {
    this.desiredCount = this.cfg.servers.count;
    // Cohorts.
    while (this.cohorts.length < this.cfg.clients.cohorts) {
      const c = this.makeCohort();
      this.adopt(c, this.answerFor(c));
      const offset = this.rng.next() * this.effectiveTtlMs(c);
      const wait = this.boundByUpstream(c, Math.max(100, offset));
      c.reResolveEvent = this.queue.schedule(this.now + wait, () => this.resolveCohort(c));
      this.cohorts.push(c);
    }
    while (this.cohorts.length > this.cfg.clients.cohorts) {
      const c = this.cohorts.pop();
      if (c?.reResolveEvent) c.reResolveEvent.active = false;
    }
    // Baseline fleet size: spawn booting servers up, drain extras down. Count
    // only the servers that are staying — one already draining is on its way
    // out, and counting it again would drain another in its place on every
    // step of a slider being dragged down.
    let staying = this.servers.filter((s) => s.state === 'healthy' || s.state === 'booting').length;
    while (staying < this.cfg.servers.count) {
      this.spawnServer(false);
      staying++;
    }
    while (staying > this.cfg.servers.count) {
      const victim = this.servers.find((s) => s.state === 'healthy') ?? this.servers.find((s) => s.state === 'booting');
      if (!victim) break;
      this.removeServer(victim, true);
      staying--;
    }
    this.rebalance();
  }

  // -- Manual actions (UI) -----------------------------------------------------

  /** Kill a healthy server: hard (black hole) or graceful (drain then down). */
  killServer(graceful: boolean): void {
    const healthy = this.servers.filter((s) => s.state === 'healthy');
    if (healthy.length === 0) return;
    const victim = healthy[Math.floor(this.rng.next() * healthy.length)];
    this.removeServer(victim, graceful);
  }

  /** Manually launch n servers (they boot in). */
  addServers(n: number): void {
    for (let i = 0; i < n; i++) {
      if (this.liveCount() >= this.cfg.scaling.maxServers) break;
      this.spawnServer(false);
    }
    this.metrics.log(this.now, 'info', `Manual scale-out: launching ${n} server(s)`);
    this.rebalance();
  }

  // -- The fast loop: water-filling fixed point --------------------------------

  /**
   * Recompute the rate field. Each cohort spreads its offered load over the IPs
   * its connections are on (the answer it cached, weighted with older answers
   * while connections are kept alive); traffic to down IPs is a stale hit that
   * re-picks (RST) onto the cohort's reachable servers; servers fill to capacity
   * and shed the rest, which re-picks again — solved to a fixed point by
   * water-filling.
   */
  private rebalance(): void {
    const total = this.totalOffered();
    const sumW = this.cohorts.reduce((a, c) => a + c.weight, 0) || 1;
    const n = this.servers.length;
    const idx = new Map<number, number>();
    this.servers.forEach((s, i) => idx.set(s.id, i));

    const cap = this.servers.map((s) => this.effectiveCapacity(s));
    const remaining = cap.slice();
    const natural = new Array(n).fill(0); // pre-shed even-split demand per server
    const served = new Array(n).fill(0);

    const reachOf: number[][] = [];
    /** Pool weight of each reachable server, parallel to reachOf (all 1 without pooling). */
    const weightOf: number[][] = [];
    const demand: number[] = [];
    let staleHit = 0;
    let staleUnavail = 0;
    const serving = (id: number) => {
      const i = idx.get(id);
      return i !== undefined && this.serves(this.servers[i]);
    };

    for (const c of this.cohorts) {
      c.offeredRate = total * (c.weight / sumW);
      c.servedRate = 0;
      c.staleRate = 0;
      c.unavailRate = 0;
      const pool = this.pooled(c, serving);
      const reach: number[] = [];
      const weights: number[] = [];
      let poolWeight = 0;
      let reachWeight = 0;
      for (let j = 0; j < pool.ids.length; j++) {
        const w = pool.weights[j];
        poolWeight += w;
        const i = idx.get(pool.ids[j]);
        if (i !== undefined && this.serves(this.servers[i])) {
          reach.push(i);
          weights.push(w);
          reachWeight += w;
        }
      }
      reachOf.push(reach);
      weightOf.push(weights);
      if (poolWeight > 0) {
        const dead = (poolWeight - reachWeight) / poolWeight;
        const sh = c.offeredRate * dead;
        c.staleRate = sh;
        staleHit += sh;
      }
      if (reach.length === 0) {
        c.unavailRate = c.offeredRate;
        staleUnavail += c.offeredRate;
        demand.push(0);
        continue;
      }
      demand.push(c.offeredRate);
      // Natural split by pool weight (the dead portion re-picks onto the reachable).
      for (let j = 0; j < reach.length; j++) natural[reach[j]] += (c.offeredRate * weights[j]) / reachWeight;
    }

    // Iterative water-fill: place demand onto reachable pooled servers with
    // headroom; overflow (RST) re-picks among the cohort's other pooled servers.
    // With RST shedding off the fast loop is disabled: a single pass places the
    // natural split, and whatever hit an over-capacity server is lost (no re-pick).
    const iters = this.cfg.servers.rstShedding ? WATERFILL_ITERS : 1;
    for (let iter = 0; iter < iters; iter++) {
      const incoming = new Array(n).fill(0);
      const plans: { k: number; active: number[]; shares: number[] }[] = [];
      let any = false;
      for (let k = 0; k < this.cohorts.length; k++) {
        if (demand[k] <= EPS) continue;
        const reach = reachOf[k];
        const active: number[] = [];
        const activeWeights: number[] = [];
        let activeWeight = 0;
        for (let j = 0; j < reach.length; j++) {
          if (remaining[reach[j]] <= EPS) continue;
          active.push(reach[j]);
          activeWeights.push(weightOf[k][j]);
          activeWeight += weightOf[k][j];
        }
        if (active.length === 0 || activeWeight <= 0) continue;
        any = true;
        const shares = activeWeights.map((w) => (demand[k] * w) / activeWeight);
        for (let j = 0; j < active.length; j++) incoming[active[j]] += shares[j];
        plans.push({ k, active, shares });
      }
      if (!any) break;
      const ratio = new Array(n).fill(0);
      for (let i = 0; i < n; i++) {
        const take = Math.min(incoming[i], remaining[i]);
        served[i] += take;
        remaining[i] -= take;
        ratio[i] = incoming[i] > EPS ? take / incoming[i] : 0;
      }
      for (const p of plans) {
        let got = 0;
        for (let j = 0; j < p.active.length; j++) got += p.shares[j] * ratio[p.active[j]];
        demand[p.k] -= got;
        this.cohorts[p.k].servedRate += got;
      }
    }

    let capShort = 0;
    for (let k = 0; k < this.cohorts.length; k++) {
      if (demand[k] > EPS) {
        this.cohorts[k].unavailRate += demand[k];
        capShort += demand[k];
      }
    }

    // Per-server runtime from the natural (pre-shed) demand — the overload/RST
    // signal the tiles and shed chart show.
    let shed = 0;
    let totalServed = 0;
    let loadSum = 0;
    let loadMax = 0;
    let servingCount = 0;
    let servingCap = 0;
    let inUse = 0;
    let reachableCap = 0;
    for (let i = 0; i < n; i++) {
      const s = this.servers[i];
      s.assignedRate = natural[i];
      s.servedRate = served[i];
      const over = Math.max(0, natural[i] - cap[i]);
      s.shedRate = over;
      s.overloaded = cap[i] > 0 && natural[i] >= this.cfg.servers.shedThreshold * cap[i];
      shed += over;
      totalServed += served[i];
      if (this.serves(s)) {
        servingCount++;
        servingCap += cap[i];
        const load = cap[i] > 0 ? natural[i] / cap[i] : 0;
        loadSum += load;
        loadMax = Math.max(loadMax, load);
        if (natural[i] > EPS) {
          inUse++;
          reachableCap += cap[i];
        }
      }
    }
    this.inUse = inUse;
    this.servingCount = servingCount;
    this.fleetUtil = servingCap > EPS ? total / servingCap : (total > 0 ? Infinity : 0);
    this.meanLoad = servingCount > 0 ? loadSum / servingCount : 0;
    this.maxLoad = loadMax;

    this.rates = {
      offered: total,
      served: totalServed,
      shed,
      staleHit,
      capacityShortfall: capShort,
      staleUnavailable: staleUnavail,
      provisioned: this.provisionedCapacity(),
      reachable: reachableCap,
    };
  }

  private meanLoad = 0;
  private maxLoad = 0;
  private servingCount = 0;

  // -- The slow loop: the RTB Fabric publisher Lambda --------------------------

  /**
   * RTB Fabric runs a Lambda every updateIntervalMs (the private hosted zone is
   * managed by RTB Fabric, not health-checked by Route53). Each run evaluates
   * server health (with hysteresis, counted in runs) and publishes the healthy
   * IPs to Route53. This is the slow control loop — minutes — that the fast RST
   * loop covers for.
   */
  private scheduleLambda(): void {
    this.queue.schedule(this.now + this.cfg.dns.updateIntervalMs, () => {
      this.runLambda();
      this.scheduleLambda();
    });
  }

  private runLambda(): void {
    const h = this.cfg.health;
    for (const s of this.servers) {
      if (this.liveFail(s)) {
        s.consecPasses = 0;
        s.consecFails++;
        if (s.consecFails >= h.unhealthyThreshold) s.healthCheckHealthy = false;
      } else {
        s.consecFails = 0;
        s.consecPasses++;
        if (s.consecPasses >= h.healthyThreshold) s.healthCheckHealthy = true;
      }
    }
    this.pushDnsUpdate();
  }

  /** A server fails the Lambda's check for anything not cleanly serving; overload only counts if configured. */
  private liveFail(s: FabricServer): boolean {
    if (s.state !== 'healthy') return true;
    if (this.cfg.health.overloadFailsHealth && s.overloaded) return true;
    return false;
  }

  /** Publish the healthy record set (with propagation lag); fail open if none. */
  private pushDnsUpdate(): void {
    const candidates = this.healthyCandidates();
    const ids = candidates.length ? candidates : this.allServerIds();
    const failOpen = candidates.length === 0;
    if (this.cfg.dns.propagationMs > 0) {
      this.queue.schedule(this.now + this.cfg.dns.propagationMs, () => this.applyAdvertised(ids, failOpen));
    } else {
      this.applyAdvertised(ids, failOpen);
    }
  }

  private healthyCandidates(): number[] {
    return this.servers.filter((s) => s.state === 'healthy' && s.healthCheckHealthy).map((s) => s.id);
  }

  private allServerIds(): number[] {
    return this.servers.map((s) => s.id);
  }

  /**
   * Swap the record set. When the Lambda finds no healthy server it FAILS OPEN —
   * advertising every record rather than publishing an empty set that would
   * black-hole the zone, so clients keep trying (possibly dead) IPs.
   */
  private applyAdvertised(ids: number[], failOpen: boolean): void {
    this.advertised = ids.slice();
    if (failOpen && !this.failOpen) {
      this.metrics.log(this.now, 'critical', 'Publisher Lambda failing open: no healthy servers — advertising every record');
    }
    this.failOpen = failOpen;
    const set = new Set(ids);
    for (const s of this.servers) s.inDnsRecordSet = set.has(s.id);
  }

  // -- Resolution + TTL --------------------------------------------------------

  /** Make a cohort: roll EKS first, then pinned, else a plain direct client. */
  private makeCohort(): ClientCohort {
    const c = this.cfg.clients;
    const r = this.rng.next();
    let kind: 'direct' | 'eks' = 'direct';
    let pinned = false;
    if (r < c.eksFraction) kind = 'eks';
    else if (r < c.eksFraction + c.pinnedFraction) pinned = true;
    const weight = Math.max(0.05, 1 + (this.rng.next() * 2 - 1) * c.heterogeneity);
    return new ClientCohort(weight, pinned, kind, this.deliveryRng.next());
  }

  /**
   * The cache TTL a cohort resolves on. EKS clusters resolve through a shared
   * CoreDNS cache, whose duration caps the record TTL — min(zone TTL, CoreDNS
   * cache). Direct clients use the zone TTL (×ttlMult, huge for pinned).
   */
  private effectiveTtlMs(c: ClientCohort): number {
    if (c.kind === 'eks') return Math.min(this.cfg.dns.ttlMs, this.cfg.clients.coreDnsCacheMs);
    return this.cfg.dns.ttlMs * c.ttlMult;
  }

  /** A cohort re-resolves: take the answer delivery hands it, re-arm its TTL. */
  private resolveCohort(c: ClientCohort): void {
    this.adopt(c, this.answerFor(c));
    c.lastResolvedAt = this.now;
    // Lookups replayed before t0 (the pool warm start) are not part of the run.
    if (this.now >= 0) this.metrics.countReResolve();
    const jitter = 1 + (this.rng.next() * 2 - 1) * this.cfg.dns.ttlJitter;
    const wait = this.boundByUpstream(c, Math.max(100, this.effectiveTtlMs(c) * jitter));
    if (c.reResolveEvent) c.reResolveEvent.active = false;
    c.reResolveEvent = this.queue.schedule(this.now + wait, () => this.resolveCohort(c));
  }

  // -- Client connection pools ---------------------------------------------------

  /**
   * How far before t0 to start replaying lookups so pools open in steady state:
   * the keep-alive window itself, plus a lead-in long enough for every cohort
   * to have moved off the answer the replay starts them all on (one source
   * refresh for a shared answer, and one TTL). Nothing without keep-alive.
   */
  private poolWarmUpMs(): number {
    const keep = this.cfg.clients.connectionKeepAliveMs;
    if (keep <= 0) return 0;
    const d = this.cfg.delivery;
    const shared = d.mode === 'cache' || d.mode === 'lb';
    return keep + (shared ? Math.max(1000, d.refreshMs) : 0) + this.cfg.dns.ttlMs * (1 + this.cfg.dns.ttlJitter);
  }

  /**
   * A cohort takes a new answer. DNS now says this, but its connections only
   * catch up as they are replaced, so the answer it displaces stays on record
   * for as long as a connection opened under it could still be alive.
   */
  private adopt(c: ClientCohort, answer: number[]): void {
    c.cachedSet = answer;
    const keep = this.cfg.clients.connectionKeepAliveMs;
    const last = c.held[c.held.length - 1];
    if (keep <= 0 || !last) {
      // No pooling, or the first answer: treat it as held all along.
      c.held = [{ since: -Infinity, set: answer }];
      return;
    }
    if (sameMembers(last.set, answer)) {
      last.set = answer;
    } else {
      c.held.push({ since: this.now, set: answer });
    }
    // Drop answers that were replaced before the keep-alive window opened.
    while (c.held.length > 1 && c.held[1].since <= this.now - keep) c.held.shift();
  }

  /**
   * The IPs a cohort's connections are on, with their relative weights.
   *
   * Connections are replaced at an even rate — each lives for the keep-alive —
   * and a replacement dials an IP from the answer the cohort holds at that
   * moment. So the pool is the time-average of the answers held over the
   * trailing keep-alive window: an IP that just left the answer still carries
   * its full share and fades over the window, and a new IP fills in over the
   * same span. With no keep-alive the pool is simply the latest answer.
   *
   * A connection to a server that has gone away is broken, and the client only
   * redials IPs in its current answer — so a dead IP stays in the pool (as a
   * stale target) only while DNS still hands it out.
   */
  private pooled(c: ClientCohort, serving: (id: number) => boolean): { ids: number[]; weights: number[] } {
    const keep = this.cfg.clients.connectionKeepAliveMs;
    if (keep <= 0 || c.held.length <= 1) {
      return { ids: c.cachedSet, weights: new Array(c.cachedSet.length).fill(1) };
    }
    const windowStart = this.now - keep;
    const weightById = new Map<number, number>();
    for (let j = 0; j < c.held.length; j++) {
      const answer = c.held[j];
      if (answer.set.length === 0) continue;
      const until = j + 1 < c.held.length ? c.held[j + 1].since : this.now;
      const span = until - Math.max(answer.since, windowStart);
      if (span <= 0) continue;
      const each = span / answer.set.length;
      for (const id of answer.set) weightById.set(id, (weightById.get(id) ?? 0) + each);
    }
    const current = new Set(c.cachedSet);
    const ids: number[] = [];
    const weights: number[] = [];
    for (const [id, w] of weightById) {
      if (!current.has(id) && !serving(id)) continue;
      ids.push(id);
      weights.push(w);
    }
    return { ids, weights };
  }

  // -- Delivery: what one answer carries, and who shares it ---------------------

  /**
   * The records a cohort is handed by one lookup. With delivery at its
   * defaults that is the whole advertised record set — RTB Fabric's private
   * zone returns every healthy IP to every client. A subset, an intermediary,
   * or a load balancer change which records the answer carries; a non-EDNS
   * cohort then keeps only the head of it.
   */
  private answerFor(c: ClientCohort): number[] {
    const d = this.cfg.delivery;
    const answer = d.mode === 'cache' || d.mode === 'lb' ? this.upstreamAnswer() : this.sourceAnswer(false);
    if (!this.isNonEdns(c)) return answer.slice();
    const fit = Math.max(1, this.cfg.clients.truncatedAnswerSize);
    if (answer.length <= fit) return answer.slice();
    // 512 bytes hold the head of the list. A server that shuffles per response
    // gives each truncated client a different head; one that does not gives
    // them all the same one.
    return d.shuffleOrder ? this.sample(answer, fit) : answer.slice(0, fit);
  }

  /** Whether a cohort is on a resolver path that truncates (no EDNS0, no TCP retry). */
  private isNonEdns(c: ClientCohort): boolean {
    return c.truncationRank < this.cfg.clients.nonEdnsFraction;
  }

  /**
   * One answer from the authoritative source: the whole record set, or a
   * random `answerSize` of it. `shuffled` returns the records in random order
   * (what a recursive caller receives); otherwise in record-set order.
   */
  private sourceAnswer(shuffled: boolean): number[] {
    const all = this.advertised;
    const n = this.cfg.delivery.answerSize;
    const subset = n > 0 && n < all.length;
    if (!subset && !shuffled) return all;
    const picked = this.sample(all, subset ? n : all.length);
    return shuffled ? picked : picked.sort((a, b) => a - b);
  }

  /**
   * The intermediary's answer: whatever it last fetched, handed out unchanged
   * until it is due to ask again. It only returns to the source when a client
   * asks after that — so between trips every client is handed the same records.
   *
   * A caching intermediary replays the answer as it came. A load balancer
   * treats it as its pool: it probes the addresses it resolved and hands out
   * the ones that answer.
   */
  private upstreamAnswer(): number[] {
    if (this.now >= this.heldUntil) {
      const fetched = this.sourceAnswer(true);
      this.heldAnswer = this.cfg.delivery.mode === 'lb' ? this.healthyEndpoints(fetched) : fetched;
      this.lastRefreshAt = this.now;
      this.heldUntil = this.now + Math.max(1000, this.cfg.delivery.refreshMs);
    }
    return this.heldAnswer;
  }

  /**
   * The load balancer's health monitor: of the addresses it resolved, the ones
   * that are serving. If none are it falls back to the whole pool rather than
   * answer with nothing.
   */
  private healthyEndpoints(pool: number[]): number[] {
    const up = pool.filter((id) => {
      const s = this.servers.find((x) => x.id === id);
      return s !== undefined && this.serves(s);
    });
    return up.length > 0 ? up : pool;
  }

  /**
   * Behind an intermediary that hands out an answer's remaining lifetime as its
   * TTL, a client's cache cannot outlive the intermediary's: it expires with
   * it, and the client is back for the next answer moments later. Pinned
   * cohorts ignore TTLs, this one included.
   */
  private boundByUpstream(c: ClientCohort, wait: number): number {
    const d = this.cfg.delivery;
    if (d.mode !== 'cache' || !d.passRemainingTtl || c.pinned) return wait;
    const remaining = Math.max(0, this.heldUntil - this.now);
    return Math.min(wait, remaining + this.deliveryRng.next() * UPSTREAM_LAG_MS);
  }

  /** k records drawn uniformly from src without replacement, in random order. */
  private sample(src: number[], k: number): number[] {
    const a = src.slice();
    const n = Math.min(k, a.length);
    for (let i = 0; i < n; i++) {
      const j = i + Math.floor(this.deliveryRng.next() * (a.length - i));
      const t = a[i];
      a[i] = a[j];
      a[j] = t;
    }
    a.length = n;
    return a;
  }

  // -- Lifecycle ---------------------------------------------------------------

  private spawnServer(isReplacement: boolean): FabricServer {
    const s = new FabricServer(this.jitterCapacity(), this.jitterBoot());
    s.state = 'booting';
    s.bornAt = this.now;
    s.healthCheckHealthy = false;
    s.isReplacement = isReplacement;
    this.servers.push(s);
    this.queue.schedule(this.now + s.bootMs, () => {
      if (s.state !== 'booting') return;
      s.state = 'healthy';
      s.healthyAt = this.now;
      this.metrics.totals.serversBooted++;
      this.metrics.log(this.now, 'info', `Server ${s.id} booted — warming up (${(this.cfg.servers.warmupMs / 1000).toFixed(0)}s)`);
    });
    return s;
  }

  /** Remove a server: graceful drain (keeps serving cached traffic) then down. */
  private removeServer(s: FabricServer, graceful: boolean): void {
    if (s.state === 'down' || s.state === 'draining') return;
    s.healthCheckHealthy = false;
    this.metrics.totals.serversKilled++;
    if (graceful && this.cfg.servers.drainMs > 0) {
      s.state = 'draining';
      this.metrics.log(this.now, 'warn', `Server ${s.id} draining (${(this.cfg.servers.drainMs / 1000).toFixed(0)}s)`);
      this.queue.schedule(this.now + this.cfg.servers.drainMs, () => {
        if (s.state === 'draining') this.downServer(s);
      });
    } else {
      this.metrics.log(this.now, 'critical', `Server ${s.id} down — black-holing cached traffic`);
      this.downServer(s);
    }
  }

  private downServer(s: FabricServer): void {
    s.state = 'down';
    s.inDnsRecordSet = false;
    // Maintain fleet size: a replacement boots in (the ~5min scale-out clock).
    if (this.cfg.servers.autoReplace && this.liveCount() < this.desiredCount) {
      this.metrics.totals.serverReplacements++;
      this.spawnServer(true);
      this.metrics.log(this.now, 'info', `Replacement for server ${s.id} launching (boot ~${(this.cfg.servers.bootMs / 1000 / 60).toFixed(1)}min)`);
    }
    // Drop the dead tile once caches have had time to expire off it.
    this.queue.schedule(this.now + this.cfg.dns.ttlMs * 2 + DOWN_CLEANUP_PAD_MS, () => {
      const i = this.servers.indexOf(s);
      if (i >= 0 && s.state === 'down') this.servers.splice(i, 1);
    });
  }

  // -- Autoscale + traffic shape -----------------------------------------------

  private scheduleTick(): void {
    this.queue.schedule(this.now + TICK_MS, () => {
      this.maybeAutoScale();
      this.scheduleTick();
    });
  }

  private maybeAutoScale(): void {
    const sc = this.cfg.scaling;
    if (!sc.autoScaleEnabled) return;
    if (this.now - this.lastScaleAt < sc.cooldownMs) return;
    const live = this.liveCount();
    if (this.fleetUtil > sc.targetUtilization && live < sc.maxServers) {
      const add = Math.min(sc.scaleStep, sc.maxServers - live);
      for (let i = 0; i < add; i++) this.spawnServer(false);
      this.lastScaleAt = this.now;
      this.metrics.totals.scaleOutEvents++;
      this.metrics.log(
        this.now,
        'warn',
        `Scale-out: launching ${add} server(s) — fleet util ${Math.round(this.fleetUtil * 100)}%`,
      );
    }
  }

  private totalOffered(): number {
    const t = this.cfg.traffic;
    let base: number;
    switch (t.shape) {
      case 'steady':
        base = t.baseRatePerSec;
        break;
      case 'ramp':
        base = t.baseRatePerSec + (t.peakRatePerSec - t.baseRatePerSec) * Math.min(1, this.now / Math.max(1, t.rampDurationMs));
        break;
      case 'pulse': {
        const period = Math.max(1000, t.rampDurationMs);
        base = this.now % period < period * 0.4 ? t.peakRatePerSec : t.baseRatePerSec;
        break;
      }
    }
    return base * this.pulseFactor;
  }

  // -- Helpers -----------------------------------------------------------------

  private serves(s: FabricServer): boolean {
    return s.state === 'healthy' || s.state === 'draining';
  }

  private effectiveCapacity(s: FabricServer): number {
    if (!this.serves(s)) return 0;
    const w = this.cfg.servers.warmupMs;
    if (s.state === 'healthy' && s.healthyAt >= 0 && w > 0 && this.now < s.healthyAt + w) {
      const ramp = Math.max(0.05, (this.now - s.healthyAt) / w);
      return s.fullCapacity * ramp;
    }
    return s.fullCapacity;
  }

  private provisionedCapacity(): number {
    let sum = 0;
    for (const s of this.servers) if (s.state !== 'down') sum += s.fullCapacity;
    return sum;
  }

  /** Servers the fleet is running right now: booting and draining included, down ones not. */
  liveCount(): number {
    let n = 0;
    for (const s of this.servers) if (s.state !== 'down') n++;
    return n;
  }

  private jitterCapacity(): number {
    return Math.max(1, this.cfg.servers.capacityPerSec * (1 + (this.rng.next() * 2 - 1) * this.cfg.servers.capacityJitter));
  }

  private jitterBoot(): number {
    return Math.max(1000, this.rng.logNormal(this.cfg.servers.bootMs, this.cfg.servers.bootJitter));
  }

  private gauges(): DnsGauges {
    let healthy = 0;
    let booting = 0;
    let overloaded = 0;
    let draining = 0;
    let down = 0;
    let advCount = 0;
    let advCap = 0;
    for (const s of this.servers) {
      switch (s.state) {
        case 'healthy':
          healthy++;
          break;
        case 'booting':
          booting++;
          break;
        case 'draining':
          draining++;
          break;
        case 'down':
          down++;
          break;
      }
      if (s.overloaded && this.serves(s)) overloaded++;
      if (s.inDnsRecordSet) {
        advCount++;
        advCap += this.effectiveCapacity(s);
      }
    }
    return {
      offeredRate: this.rates.offered,
      servedRate: this.rates.served,
      advertisedHealthyCount: advCount,
      advertisedCapacity: advCap,
      meanServerLoad: this.meanLoad,
      maxServerLoad: this.maxLoad,
      healthyCount: healthy,
      bootingCount: booting,
      overloadedCount: overloaded,
      drainingCount: draining,
      downCount: down,
      inUseCount: this.inUse,
      provisionedCapacity: this.provisionedCapacity(),
      reachableCapacity: this.rates.reachable,
    };
  }

  private detectConditions(): void {
    const avail = this.metrics.availability(10_000);
    const degraded = avail < this.cfg.slaTarget;
    if (degraded && !this.degradedWas) {
      this.throttledLog('degraded', 5000, 'critical', `Availability below SLO: ${(avail * 100).toFixed(1)}% < ${(this.cfg.slaTarget * 100).toFixed(0)}%`);
    }
    this.degradedWas = degraded;
  }

  private throttledLog(key: string, intervalMs: number, severity: 'info' | 'warn' | 'critical', message: string): void {
    const last = this.lastLogAt[key] ?? -Infinity;
    if (this.now - last < intervalMs) return;
    this.lastLogAt[key] = this.now;
    this.metrics.log(this.now, severity, message);
  }

  // -- Views -------------------------------------------------------------------

  /** Rolling availability for the HUD (last ~10s of sim time). */
  availability(windowMs = 10_000): number {
    return this.metrics.availability(windowMs);
  }

  degradedActive(): boolean {
    return this.degradedWas;
  }

  serverViews(): DnsServerView[] {
    return this.servers.map((s) => {
      const cap = this.effectiveCapacity(s);
      const bootElapsed = this.now - s.bornAt;
      return {
        id: s.id,
        state: s.state,
        overloaded: s.overloaded,
        capacity: cap,
        assignedRate: s.assignedRate,
        servedRate: s.servedRate,
        shedRate: s.shedRate,
        load: cap > 0 ? s.assignedRate / cap : 0,
        inDnsRecordSet: s.inDnsRecordSet,
        healthCheckHealthy: s.healthCheckHealthy,
        bootProgress: s.state === 'booting' ? Math.max(0, Math.min(1, bootElapsed / s.bootMs)) : 0,
        secondsUntilHealthy: s.state === 'booting' ? Math.max(0, (s.bootMs - bootElapsed) / 1000) : 0,
      };
    });
  }

  dnsView(): DnsControlView {
    const advCap = this.servers.reduce((a, s) => a + (s.inDnsRecordSet ? this.effectiveCapacity(s) : 0), 0);
    const healthyKnown = this.servers.filter((s) => s.state === 'healthy' && s.healthCheckHealthy).length;
    // The DNS update event is the soonest queued at updateIntervalMs cadence; we
    // approximate the countdown from the cadence and now.
    const period = this.cfg.dns.updateIntervalMs;
    const msUntil = period - (this.now % period);
    return {
      advertised: this.advertised.slice(),
      advertisedCount: this.advertised.length,
      advertisedCapacity: advCap,
      healthyKnownCount: healthyKnown,
      totalServers: this.servers.length,
      failOpen: this.failOpen,
      msUntilUpdate: msUntil,
      ttlMs: this.cfg.dns.ttlMs,
      updateIntervalMs: this.cfg.dns.updateIntervalMs,
      inUseCount: this.inUse,
      servingCount: this.servingCount,
      reachableCapacity: this.rates.reachable,
      deployedCapacity: this.rates.provisioned,
      delivery: this.deliveryView(),
    };
  }

  private deliveryView(): DnsDeliveryView {
    const d = this.cfg.delivery;
    const shared = d.mode === 'cache' || d.mode === 'lb';
    return {
      mode: d.mode,
      active: shared || d.answerSize > 0 || this.cfg.clients.nonEdnsFraction > 0,
      answerSize: d.answerSize,
      heldAnswer: shared ? this.heldAnswer.slice() : [],
      refreshMs: d.refreshMs,
      msUntilRefresh: shared ? Math.max(0, this.heldUntil - this.now) : 0,
      lastRefreshAt: this.lastRefreshAt,
    };
  }

  clientViews(): DnsClientView[] {
    const down = new Set(this.servers.filter((s) => s.state === 'down').map((s) => s.id));
    const up = new Set(this.servers.filter((s) => this.serves(s)).map((s) => s.id));
    return this.cohorts.map((c) => ({
      id: c.id,
      offeredRate: c.offeredRate,
      cachedSet: c.cachedSet.slice(),
      pooled: this.pooledView(c, up),
      staleIds: c.cachedSet.filter((id) => down.has(id)),
      pinned: c.pinned,
      kind: c.kind,
      nonEdns: this.isNonEdns(c),
      effectiveTtlMs: this.effectiveTtlMs(c),
      msUntilReResolve: c.reResolveEvent ? Math.max(0, c.reResolveEvent.time - this.now) : 0,
      lastResolvedAt: c.lastResolvedAt,
      servedRate: c.servedRate,
      shedRate: 0,
      staleRate: c.staleRate,
      unavailableRate: c.unavailRate,
    }));
  }

  /** A cohort's connection pool as shares, the answer's own IPs first. */
  private pooledView(c: ClientCohort, up: Set<number>): DnsPooledIp[] {
    const pool = this.pooled(c, (id) => up.has(id));
    const total = pool.weights.reduce((a, w) => a + w, 0) || 1;
    const current = new Set(c.cachedSet);
    const out: DnsPooledIp[] = pool.ids.map((id, j) => ({ id, share: pool.weights[j] / total, inAnswer: current.has(id) }));
    return out.sort((a, b) => Number(b.inAnswer) - Number(a.inAnswer));
  }

  flowView(): DnsFlowView {
    return {
      offeredRate: this.rates.offered,
      servedRate: this.rates.served,
      shedRate: this.rates.shed,
      staleRate: this.rates.staleHit,
      unavailableRate: this.rates.capacityShortfall + this.rates.staleUnavailable,
      inbound: this.servers
        .filter((s) => s.assignedRate > 0 || this.serves(s))
        .map((s) => ({ serverId: s.id, rate: s.assignedRate, served: s.servedRate })),
    };
  }

  bidderViews(): { id: number }[] {
    return Array.from({ length: this.cfg.bidders.count }, (_, i) => ({ id: i }));
  }
}

/** Whether two answers name the same IPs, whatever their order. */
function sameMembers(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false;
  const seen = new Set(a);
  for (const id of b) if (!seen.has(id)) return false;
  return true;
}
