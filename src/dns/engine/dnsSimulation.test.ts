/**
 * Invariant tests for the DNS load-distribution engine — also the preset-tuning
 * harness. The two guards that matter most:
 *   - timescale separation: after a server dies, the staleness scar is bounded
 *     by TTL, not by the fast RST loop (TTL is a failover lever, not a fix);
 *   - playback determinism: the same seed gives the same availability trace
 *     regardless of how coarsely step() advances time (it must, since the model
 *     is integrated analytically between events).
 * The delivery tests pin the third: a partial answer only costs capacity once
 * clients share it — through an intermediary's cache, a load balancer's pool, or
 * a fixed record order in front of truncating clients. And the connection-pool
 * tests pin the fourth: an answer only steers new connections, so traffic
 * trails the answers by the keep-alive.
 */

import { describe, expect, it } from 'vitest';
import { baseConfig, cloneDnsConfig, DNS_PRESETS, dnsPresetById } from './presets';
import { DnsSimulation } from './dnsSimulation';
import type { DnsSimulationConfig } from './types';

/**
 * Advance the sim by exactly durationMs, in steps of at most stepMs (the last
 * step is clamped so a stepMs that doesn't divide durationMs can't overshoot).
 */
function run(sim: DnsSimulation, durationMs: number, stepMs = 1000): void {
  let elapsed = 0;
  while (elapsed < durationMs) {
    const dt = Math.min(stepMs, durationMs - elapsed);
    sim.step(dt);
    elapsed += dt;
  }
}

function newSim(mutate?: (c: DnsSimulationConfig) => void): DnsSimulation {
  const cfg = baseConfig();
  if (mutate) mutate(cfg);
  return new DnsSimulation(cfg);
}

/** Availability (served ÷ offered) over closed buckets in [fromMs, toMs). */
function availBetween(sim: DnsSimulation, fromMs: number, toMs: number): number {
  let o = 0;
  let s = 0;
  for (const b of sim.metrics.buckets) {
    if (b.time < fromMs || b.time >= toMs) continue;
    o += b.offered;
    s += b.served;
  }
  return o > 0 ? s / o : 1;
}

/** A delivery scenario's config, optionally tuned. */
function deliverySim(id: string, mutate?: (c: DnsSimulationConfig) => void): DnsSimulation {
  const cfg = cloneDnsConfig(dnsPresetById(id).config);
  if (mutate) mutate(cfg);
  return new DnsSimulation(cfg);
}

/**
 * The same, with client connections following DNS at once — what the answers
 * alone do, before connection pools blur it.
 */
function dnsOnlySim(id: string, mutate?: (c: DnsSimulationConfig) => void): DnsSimulation {
  return deliverySim(id, (c) => {
    c.clients.connectionKeepAliveMs = 0;
    if (mutate) mutate(c);
  });
}

/** Share of a cohort's connections on IPs its current answer no longer names. */
function heldOverShare(c: ReturnType<DnsSimulation['clientViews']>[number]): number {
  return c.pooled.filter((ip) => !ip.inAnswer).reduce((a, ip) => a + ip.share, 0);
}

/** Servers taking traffic, sampled at each closed bucket in [fromMs, toMs). */
function inUseBetween(sim: DnsSimulation, fromMs: number, toMs: number): number[] {
  return sim.metrics.buckets.filter((b) => b.time >= fromMs && b.time < toMs).map((b) => b.inUseCount);
}

const mean = (xs: number[]) => xs.reduce((a, x) => a + x, 0) / Math.max(1, xs.length);

/** Stale-hit volume (requests to dead IPs) over [fromMs, toMs). */
function staleBetween(sim: DnsSimulation, fromMs: number, toMs: number): number {
  let v = 0;
  for (const b of sim.metrics.buckets) {
    if (b.time < fromMs || b.time >= toMs) continue;
    v += b.staleHit;
  }
  return v;
}

describe('baseline invariants', () => {
  it('steady state holds availability near 100% with capacity to spare', () => {
    const sim = newSim();
    run(sim, 120_000);
    expect(availBetween(sim, 30_000, 120_000)).toBeGreaterThan(0.99);
  });

  it('served never exceeds offered and availability stays in [0,1]', () => {
    const sim = newSim((c) => {
      c.traffic.shape = 'ramp';
    });
    run(sim, 180_000);
    for (const b of sim.metrics.buckets) {
      expect(b.served).toBeLessThanOrEqual(b.offered + 1e-6);
      expect(b.served).toBeGreaterThanOrEqual(-1e-9);
    }
  });

  it('a surge beyond total fleet capacity has irreducible loss', () => {
    // 20 × 1500 = 30k capacity; pulse to 2× of 18k = 36k > capacity.
    const sim = newSim();
    run(sim, 30_000);
    sim.triggerPulse(2, 60_000);
    run(sim, 60_000); // 30s..90s under the pulse
    const a = availBetween(sim, 45_000, 90_000);
    expect(a).toBeLessThan(0.95); // cannot serve what no server can hold
    expect(a).toBeGreaterThan(0.7); // but most still lands (≈30k/36k)
  });
});

describe('the fast loop: RST shedding', () => {
  it('RST re-pick lifts availability over a hot fleet vs no shedding', () => {
    // Every client gets all records, so load splits evenly — but a wide capacity
    // spread means low-capacity servers overload while others keep headroom.
    // Offered sits under total capacity, so the RST loop can re-pick all of it.
    const tune = (c: DnsSimulationConfig) => {
      c.traffic.baseRatePerSec = 26_000; // 26k of 30k total → aggregate headroom
      c.servers.capacityJitter = 0.4; // wide spread → partial overload
      c.clients.pinnedFraction = 0;
    };
    const withRst = newSim(tune);
    const noRst = newSim((c) => {
      tune(c);
      c.servers.rstShedding = false;
    });
    run(withRst, 120_000);
    run(noRst, 120_000);
    const a = availBetween(withRst, 60_000, 120_000);
    const b = availBetween(noRst, 60_000, 120_000);
    expect(a).toBeGreaterThan(b + 0.01); // the fast loop earns real availability
    expect(a).toBeGreaterThan(0.95);
  });
});

describe('the slow loop: TTL is a failover lever, not a fix', () => {
  it('a dead server leaves a stale-hit scar bounded by TTL', () => {
    const tune = (c: DnsSimulationConfig) => {
      c.servers.autoReplace = false; // isolate the staleness, no recovery
      c.clients.pinnedFraction = 0; // isolate TTL from pinned clients
      c.clients.eksFraction = 0; // and from CoreDNS-capped EKS clients
      // Every cohort caches the full record set, so all of them hold the victim.
    };
    const longTtl = newSim((c) => {
      tune(c);
      c.dns.ttlMs = 300_000;
    });
    const shortTtl = newSim((c) => {
      tune(c);
      c.dns.ttlMs = 10_000;
    });
    run(longTtl, 60_000);
    run(shortTtl, 60_000);
    longTtl.killServer(false);
    shortTtl.killServer(false);
    run(longTtl, 180_000); // to 240s (180s after the kill)
    run(shortTtl, 180_000);
    // Long after the kill, the short-TTL fleet has cleared the dead IP from its
    // caches; the long-TTL fleet is still hammering it.
    const longScar = staleBetween(longTtl, 180_000, 240_000);
    const shortScar = staleBetween(shortTtl, 180_000, 240_000);
    expect(longScar).toBeGreaterThan(shortScar * 5);
    expect(shortScar).toBeLessThan(longScar);
  });
});

describe('EKS / CoreDNS shared cache', () => {
  it('caps the effective TTL: EKS clusters recover from a kill far faster than direct clients under a long zone TTL', () => {
    const base = (c: DnsSimulationConfig) => {
      c.dns.ttlMs = 300_000; // long zone TTL
      c.servers.autoReplace = false;
      c.clients.pinnedFraction = 0;
    };
    const eks = newSim((c) => {
      base(c);
      c.clients.eksFraction = 1; // all clusters behind CoreDNS
      c.clients.coreDnsCacheMs = 20_000; // CoreDNS caps the 5-min TTL at 20s
    });
    const direct = newSim((c) => {
      base(c);
      c.clients.eksFraction = 0; // ordinary clients on the 5-min TTL
    });
    run(eks, 60_000);
    run(direct, 60_000);
    eks.killServer(false);
    direct.killServer(false);
    run(eks, 120_000); // to 180s (120s after the kill)
    run(direct, 120_000);
    // 60-120s after the kill: EKS (20s CoreDNS cache) has long since re-resolved
    // off the dead IP; the direct fleet (300s TTL) is still hammering it.
    const eksScar = staleBetween(eks, 120_000, 180_000);
    const directScar = staleBetween(direct, 120_000, 180_000);
    expect(directScar).toBeGreaterThan(eksScar * 5);
  });
});

describe('delivery: a partial answer costs capacity only when clients share it', () => {
  it('per-client subsets still use the whole fleet', () => {
    // 20 of 50 per answer, but every cohort draws its own 20.
    const sim = dnsOnlySim('subset');
    run(sim, 300_000);
    expect(Math.min(...inUseBetween(sim, 60_000, 300_000))).toBeGreaterThanOrEqual(48);
    expect(availBetween(sim, 60_000, 300_000)).toBeGreaterThan(0.99);
  });

  it('a caching intermediary pins every client to the one answer it holds', () => {
    // Same fleet, same 20-of-50 answers — but one answer replayed to everybody.
    const cached = dnsOnlySim('intermediary-cache');
    const direct = dnsOnlySim('subset');
    run(cached, 300_000);
    run(direct, 300_000);
    // Between refreshes exactly the cached 20 carry traffic; 30 servers idle.
    const inUse = inUseBetween(cached, 60_000, 300_000);
    expect(mean(inUse)).toBeLessThan(22);
    expect(Math.min(...inUse)).toBe(20);
    // 18k offered onto 20 × 600 = 12k of capacity: about a third is lost,
    // on a fleet that could serve it all.
    const a = availBetween(cached, 60_000, 300_000);
    expect(a).toBeLessThan(0.75);
    expect(a).toBeGreaterThan(0.6);
    expect(availBetween(direct, 60_000, 300_000)).toBeGreaterThan(a + 0.2);
  });

  it('the intermediary goes back to the source only when its cache expires', () => {
    const sim = dnsOnlySim('intermediary-cache');
    const answers = new Set<string>();
    let refreshes = 0;
    let last = sim.dnsView().delivery.lastRefreshAt;
    for (let t = 0; t < 300; t++) {
      run(sim, 1000);
      const v = sim.dnsView().delivery;
      expect(v.heldAnswer.length).toBe(20);
      answers.add(v.heldAnswer.join(','));
      if (v.lastRefreshAt !== last) {
        // Never sooner than the cache duration after the previous trip.
        expect(v.lastRefreshAt - last).toBeGreaterThanOrEqual(60_000);
        last = v.lastRefreshAt;
        refreshes++;
      }
    }
    // 300s of a 60s cache: four or so trips, each bringing a different 20.
    expect(refreshes).toBeGreaterThanOrEqual(3);
    expect(refreshes).toBeLessThanOrEqual(5);
    expect(answers.size).toBe(refreshes + 1);
  });

  it('caching the whole record set is harmless — the subset is what bites', () => {
    const sim = dnsOnlySim('intermediary-cache', (c) => {
      c.delivery.answerSize = 0;
    });
    run(sim, 300_000);
    expect(Math.min(...inUseBetween(sim, 60_000, 300_000))).toBe(50);
    expect(availBetween(sim, 60_000, 300_000)).toBeGreaterThan(0.99);
  });

  it('answers carrying the full zone TTL let clients straddle two cached answers', () => {
    const lockstep = dnsOnlySim('intermediary-cache');
    const drifting = dnsOnlySim('intermediary-cache', (c) => {
      c.delivery.passRemainingTtl = false;
    });
    run(lockstep, 300_000);
    run(drifting, 300_000);
    // Clients on their own TTL clocks hold the previous answer while others
    // already hold the next, so more servers are in use at once.
    expect(mean(inUseBetween(drifting, 60_000, 300_000))).toBeGreaterThan(mean(inUseBetween(lockstep, 60_000, 300_000)) + 5);
  });
});

describe('delivery: a load balancer with one pool filled from DNS', () => {
  it('hands every client the pool its own lookup returned', () => {
    const sim = dnsOnlySim('lb-pool');
    for (let t = 0; t < 300; t++) {
      run(sim, 1000);
      const pool = sim.dnsView().delivery.heldAnswer;
      expect(pool.length).toBe(20);
      // Clients re-resolve every 30s and the pool is re-drawn every 60s, so a
      // cohort holds the current pool or the one before it — never its own draw.
      const answers = new Set(sim.clientViews().map((c) => [...c.cachedSet].sort((a, b) => a - b).join(',')));
      expect(answers.size).toBeLessThanOrEqual(2);
      expect(answers.has([...pool].sort((a, b) => a - b).join(','))).toBe(true);
    }
    // One pool at a time is 20 servers; with stragglers on the last one, a few more.
    expect(mean(inUseBetween(sim, 60_000, 300_000))).toBeLessThan(30);
    expect(availBetween(sim, 60_000, 300_000)).toBeLessThan(0.85);
  });

  it('re-resolving faster than clients do gives each of them a different pool', () => {
    const sim = dnsOnlySim('lb-pool', (c) => {
      c.delivery.refreshMs = 5000;
    });
    run(sim, 300_000);
    expect(mean(inUseBetween(sim, 60_000, 300_000))).toBeGreaterThan(45);
    expect(availBetween(sim, 60_000, 300_000)).toBeGreaterThan(0.99);
  });

  it('its health monitor leaves a dead endpoint out, where a cache replays it', () => {
    // The zone is slow to notice (5-minute Lambda), so the dead IP stays advertised.
    const tune = (c: DnsSimulationConfig) => {
      c.delivery.answerSize = 0;
      c.delivery.refreshMs = 30_000;
      c.dns.updateIntervalMs = 300_000;
      c.servers.autoReplace = false;
    };
    /** Kill a server, let the intermediary refresh a few times, and report the victim. */
    const killAndWait = (sim: DnsSimulation): number => {
      run(sim, 10_000);
      sim.killServer(false);
      const victim = sim.serverViews().find((s) => s.state === 'down')!.id;
      run(sim, 90_000);
      return victim;
    };
    const balancer = dnsOnlySim('lb-pool', tune);
    const cache = dnsOnlySim('intermediary-cache', tune);
    const lostToBalancer = killAndWait(balancer);
    const lostToCache = killAndWait(cache);
    expect(balancer.dnsView().advertised).toContain(lostToBalancer);
    expect(balancer.dnsView().delivery.heldAnswer).not.toContain(lostToBalancer);
    expect(cache.dnsView().delivery.heldAnswer).toContain(lostToCache);
  });
});

describe('delivery: truncated (non-EDNS) clients', () => {
  /** Mean load of the 20 busiest servers over the mean of the other 30. */
  function skew(sim: DnsSimulation): number {
    const loads = sim
      .serverViews()
      .map((s) => s.load)
      .sort((a, b) => a - b);
    return mean(loads.slice(-20)) / mean(loads.slice(0, 30));
  }

  it('keep only the head of the answer', () => {
    const sim = deliverySim('truncated');
    run(sim, 30_000);
    const cohorts = sim.clientViews();
    const truncated = cohorts.filter((c) => c.nonEdns);
    expect(truncated.length).toBeGreaterThan(0);
    expect(truncated.length).toBeLessThan(cohorts.length);
    for (const c of cohorts) expect(c.cachedSet.length).toBe(c.nonEdns ? 20 : 50);
  });

  it('a fixed record order aims every truncated client at the same servers', () => {
    const fixed = dnsOnlySim('truncated');
    const shuffled = dnsOnlySim('truncated', (c) => {
      c.delivery.shuffleOrder = true;
    });
    run(fixed, 300_000);
    run(shuffled, 300_000);
    // Fixed order: the 20 at the head carry the truncated half on top of their
    // share of everyone else — around three times the load of the other 30.
    expect(skew(fixed)).toBeGreaterThan(2.5);
    // Shuffled per response, each truncated client keeps a different 20.
    expect(skew(shuffled)).toBeLessThan(2);
    const heads = new Set(fixed.clientViews().filter((c) => c.nonEdns).map((c) => [...c.cachedSet].sort((a, b) => a - b).join(',')));
    expect(heads.size).toBe(1);
  });

  it('the non-EDNS fraction moves the same cohorts in and out, live', () => {
    const sim = deliverySim('truncated');
    const before = sim.clientViews().filter((c) => c.nonEdns).map((c) => c.id);
    sim.cfg.clients.nonEdnsFraction = 1;
    expect(sim.clientViews().every((c) => c.nonEdns)).toBe(true);
    sim.cfg.clients.nonEdnsFraction = 0.5;
    expect(sim.clientViews().filter((c) => c.nonEdns).map((c) => c.id)).toEqual(before);
  });
});

describe('client connection pools: an answer only steers new connections', () => {
  it('without keep-alive a pool is the latest answer, evenly shared', () => {
    const sim = dnsOnlySim('intermediary-cache');
    run(sim, 150_000);
    for (const c of sim.clientViews()) {
      expect(c.pooled.map((ip) => ip.id)).toEqual(c.cachedSet);
      expect(c.pooled.every((ip) => ip.inAnswer)).toBe(true);
      for (const ip of c.pooled) expect(ip.share).toBeCloseTo(1 / c.cachedSet.length, 12);
    }
  });

  it('an IP that leaves the answer fades out over the keep-alive while its replacement fills in', () => {
    // One long-lived cached answer, then a single change to watch.
    const sim = deliverySim('intermediary-cache', (c) => {
      c.clients.connectionKeepAliveMs = 100_000;
      c.delivery.refreshMs = 400_000;
    });
    // Until the cache first expires, every pool is the one answer held all along.
    run(sim, 200_000);
    for (const c of sim.clientViews()) {
      expect(c.pooled.length).toBe(20);
      expect(heldOverShare(c)).toBe(0);
    }
    const before = sim.dnsView().delivery.lastRefreshAt;
    while (sim.dnsView().delivery.lastRefreshAt === before) run(sim, 1000);
    const changedAt = sim.dnsView().delivery.lastRefreshAt;
    const at = (afterMs: number) => {
      run(sim, changedAt + afterMs - sim.now);
      return sim.clientViews();
    };

    // Just after: DNS names the new 20, but nearly all connections are still
    // on the old ones — the IPs it dropped hold most of the pool.
    const early = at(10_000);
    for (const c of early) {
      expect(c.pooled.length).toBeGreaterThan(20);
      expect(c.pooled.reduce((a, ip) => a + ip.share, 0)).toBeCloseTo(1, 9);
    }
    const earlyShare = mean(early.map(heldOverShare));
    expect(earlyShare).toBeGreaterThan(0.3);

    // Half-way through the keep-alive the held-over share has roughly halved.
    const midShare = mean(at(50_000).map(heldOverShare));
    expect(midShare).toBeLessThan(earlyShare * 0.7);
    expect(midShare).toBeGreaterThan(earlyShare * 0.4);

    // Once every connection has turned over, the pool is the answer again.
    for (const c of at(105_000)) {
      expect(c.pooled.length).toBe(20);
      expect(heldOverShare(c)).toBe(0);
    }
  });

  it('keeps the servers of older answers in play behind a shared answer', () => {
    const pooled = deliverySim('intermediary-cache'); // 90s keep-alive, 60s cache
    const dnsOnly = dnsOnlySim('intermediary-cache');
    run(pooled, 300_000);
    run(dnsOnly, 300_000);
    // Traffic trails across the last couple of answers instead of one.
    expect(Math.min(...inUseBetween(pooled, 0, 300_000))).toBeGreaterThan(25);
    expect(mean(inUseBetween(dnsOnly, 60_000, 300_000))).toBeLessThan(22);
    // Enough reachable capacity for the RST loop to place nearly everything …
    expect(availBetween(pooled, 0, 300_000)).toBeGreaterThan(0.98);
    expect(availBetween(dnsOnly, 60_000, 300_000)).toBeLessThan(0.75);
    // … but the load is still lopsided: servers run well past capacity before shedding.
    const hottest = pooled.metrics.buckets.map((b) => b.maxServerLoad);
    expect(mean(hottest)).toBeGreaterThan(1.3);
    expect(pooled.metrics.totals.shed).toBeGreaterThan(0);
  });

  it('opens in steady state: pools are already blended at t0', () => {
    const sim = deliverySim('intermediary-cache');
    const cohorts = sim.clientViews();
    expect(mean(cohorts.map((c) => c.pooled.length))).toBeGreaterThan(25);
    // Lookups replayed to warm the pools are not counted as part of the run.
    expect(sim.metrics.totals.reResolves).toBe(0);
    expect(sim.now).toBe(0);
  });

  it('a long keep-alive spreads a shared answer over most of the fleet', () => {
    const sim = deliverySim('intermediary-cache', (c) => {
      c.clients.connectionKeepAliveMs = 300_000;
    });
    run(sim, 300_000);
    expect(mean(inUseBetween(sim, 0, 300_000))).toBeGreaterThan(43);
  });

  it('a dead server leaves the pool as soon as DNS stops naming it, keep-alive or not', () => {
    const sim = newSim((c) => {
      c.clients.connectionKeepAliveMs = 300_000;
      c.clients.pinnedFraction = 0;
      c.servers.autoReplace = false;
    });
    run(sim, 30_000);
    sim.killServer(false);
    const victim = sim.serverViews().find((s) => s.state === 'down')!.id;
    // The connections broke with the server, but DNS still names it: stale hits.
    run(sim, 5000);
    expect(sim.clientViews().some((c) => c.pooled.some((ip) => ip.id === victim))).toBe(true);
    expect(sim.flowView().staleRate).toBeGreaterThan(0);
    // A Lambda run and a TTL later nobody is handed it — and nobody holds it,
    // though far less than the 5-minute keep-alive has passed.
    run(sim, 150_000);
    expect(sim.clientViews().some((c) => c.pooled.some((ip) => ip.id === victim))).toBe(false);
    expect(sim.flowView().staleRate).toBe(0);
  });

  it('delays new capacity: a fresh server fills over the keep-alive, not at once', () => {
    const build = (keepAliveMs: number) =>
      newSim((c) => {
        c.clients.connectionKeepAliveMs = keepAliveMs;
        c.clients.pinnedFraction = 0;
        c.servers.bootMs = 30_000;
        c.servers.bootJitter = 0;
        c.servers.warmupMs = 0;
        c.scaling.autoScaleEnabled = false;
      });
    const instant = build(0);
    const pooled = build(300_000);
    for (const sim of [instant, pooled]) {
      run(sim, 10_000);
      sim.addServers(1);
      run(sim, 190_000); // booted at 40s, published by 120s, every TTL expired by ~195s
    }
    const newest = (sim: DnsSimulation) => sim.serverViews().reduce((a, s) => (s.id > a.id ? s : a));
    const others = (sim: DnsSimulation) => mean(sim.serverViews().filter((s) => s.id !== newest(sim).id).map((s) => s.assignedRate));
    // Following DNS at once, the new server carries a full share …
    expect(newest(instant).assignedRate).toBeGreaterThan(others(instant) * 0.9);
    // … while kept-alive pools have only turned over part of the way to it.
    expect(newest(pooled).assignedRate).toBeGreaterThan(0);
    expect(newest(pooled).assignedRate).toBeLessThan(others(pooled) * 0.5);
  });
});

describe('effective vs deployed capacity', () => {
  /** Effective ÷ deployed capacity, per closed bucket in [fromMs, toMs). */
  const reach = (sim: DnsSimulation, fromMs: number, toMs: number) =>
    sim.metrics.buckets.filter((b) => b.time >= fromMs && b.time < toMs).map((b) => b.reachableCapacity / b.provisionedCapacity);

  it('is all of it while every client reaches every server', () => {
    const sim = newSim();
    run(sim, 120_000);
    const v = sim.dnsView();
    expect(v.reachableCapacity).toBeCloseTo(v.deployedCapacity, 6);
    expect(mean(reach(sim, 0, 120_000))).toBeCloseTo(1, 6);
  });

  it('is only the shared answer behind a caching intermediary: 20 servers of 50', () => {
    const sim = dnsOnlySim('intermediary-cache');
    run(sim, 300_000);
    // 20 of 50 servers, give or take their capacity jitter and the hand-overs.
    const share = mean(reach(sim, 60_000, 300_000));
    expect(share).toBeGreaterThan(0.36);
    expect(share).toBeLessThan(0.46);
    // And it is what availability follows: offered above effective is lost.
    // (Seconds that begin and end on the same 20 — not ones spanning a hand-over.)
    const settled = sim.metrics.buckets.filter((b, i, all) => b.time >= 60_000 && b.inUseCount === 20 && all[i - 1].inUseCount === 20);
    expect(settled.length).toBeGreaterThan(100);
    for (const b of settled) expect(b.served / b.offered).toBeCloseTo(b.reachableCapacity / b.offeredRate, 2);
    const t = sim.metrics.totals;
    expect(t.reachableSeconds / t.provisionedSeconds).toBeGreaterThan(0.36);
    expect(t.reachableSeconds / t.provisionedSeconds).toBeLessThan(0.48);
  });

  it('grows with keep-alive, as pools reach the servers of older answers', () => {
    const none = dnsOnlySim('intermediary-cache');
    const short = deliverySim('intermediary-cache'); // 90s
    const long = deliverySim('intermediary-cache', (c) => {
      c.clients.connectionKeepAliveMs = 300_000;
    });
    for (const sim of [none, short, long]) run(sim, 300_000);
    const share = (sim: DnsSimulation) => mean(reach(sim, 60_000, 300_000));
    expect(share(short)).toBeGreaterThan(share(none) + 0.2);
    expect(share(long)).toBeGreaterThan(share(short) + 0.1);
    expect(share(long)).toBeLessThan(1);
  });

  it('counts a booted server as deployed before it is effective', () => {
    const sim = newSim((c) => {
      c.servers.bootMs = 30_000;
      c.servers.bootJitter = 0;
      c.scaling.autoScaleEnabled = false;
    });
    run(sim, 10_000);
    sim.addServers(2);
    run(sim, 5000); // still booting: paid for, taking nothing
    const v = sim.dnsView();
    expect(v.deployedCapacity).toBeGreaterThan(v.reachableCapacity * 1.05);
  });
});

describe('delivery leaves the default model untouched', () => {
  it('every client still gets every advertised record, and connects to exactly those', () => {
    const sim = newSim();
    run(sim, 120_000);
    const v = sim.dnsView();
    expect(v.delivery.active).toBe(false);
    for (const c of sim.clientViews()) {
      if (!c.pinned) expect(c.cachedSet.length).toBe(v.advertisedCount);
      expect(c.pooled.map((ip) => ip.id)).toEqual(c.cachedSet);
    }
    expect(v.inUseCount).toBe(v.servingCount);
  });
});

describe('scale-out: reactive is too slow for a short surge', () => {
  it('pre-provisioned headroom holds availability where reactive scaling cannot', () => {
    // Same offered surge; headroom already has the capacity, reactive must boot
    // (~5min) — far longer than the surge.
    const reactive = new DnsSimulation(cloneDnsConfig(dnsPresetById('reactive').config));
    const headroom = new DnsSimulation(cloneDnsConfig(dnsPresetById('headroom').config));
    run(reactive, 30_000);
    run(headroom, 30_000);
    reactive.triggerPulse(40_000 / 18_000, 120_000); // ramp offered to ~40k
    headroom.triggerPulse(40_000 / 18_000, 120_000);
    run(reactive, 120_000);
    run(headroom, 120_000);
    const r = availBetween(reactive, 45_000, 150_000);
    const h = availBetween(headroom, 45_000, 150_000);
    expect(h).toBeGreaterThan(r + 0.2);
    expect(h).toBeGreaterThan(0.95);
  });
});

describe('playback determinism', () => {
  it('availability is identical regardless of step granularity', () => {
    const build = () =>
      new DnsSimulation(
        cloneDnsConfig(
          (() => {
            const c = baseConfig();
            c.traffic.shape = 'ramp';
            return c;
          })(),
        ),
      );
    const coarse = build();
    const fine = build();
    // Same sim-time milestones, different step sizes.
    run(coarse, 30_000, 1000);
    run(fine, 30_000, 250);
    coarse.killServer(false);
    fine.killServer(false);
    run(coarse, 30_000, 1000);
    run(fine, 30_000, 250);
    coarse.triggerPulse(2, 30_000);
    fine.triggerPulse(2, 30_000);
    run(coarse, 120_000, 1000);
    run(fine, 120_000, 333);
    const a = coarse.metrics.lifetimeAvailability();
    const b = fine.metrics.lifetimeAvailability();
    expect(Math.abs(a - b)).toBeLessThan(1e-6);
    expect(coarse.metrics.totals.served).toBeCloseTo(fine.metrics.totals.served, 2);
  });
});

describe('playback determinism with connection pools', () => {
  it('pool weights move with sim time, not with how finely it is stepped', () => {
    const coarse = deliverySim('intermediary-cache');
    const fine = deliverySim('intermediary-cache');
    run(coarse, 60_000, 1000);
    run(fine, 60_000, 250);
    coarse.killServer(false);
    fine.killServer(false);
    run(coarse, 240_000, 1000);
    run(fine, 240_000, 333);
    expect(Math.abs(coarse.metrics.lifetimeAvailability() - fine.metrics.lifetimeAvailability())).toBeLessThan(1e-6);
    expect(coarse.metrics.totals.served).toBeCloseTo(fine.metrics.totals.served, 2);
    expect(coarse.metrics.totals.shed).toBeCloseTo(fine.metrics.totals.shed, 2);
  });
});

describe('changing the baseline fleet size', () => {
  const states = (sim: DnsSimulation) => {
    const v = sim.serverViews();
    const n = (state: string) => v.filter((s) => s.state === state).length;
    return { healthy: n('healthy'), booting: n('booting'), draining: n('draining') };
  };
  const fixedFleet = (c: DnsSimulationConfig) => {
    c.scaling.autoScaleEnabled = false;
  };

  it('dragged down a step at a time, drains only the difference', () => {
    // Each step of a slider drag is its own change; servers already draining
    // must not be counted again, or the whole fleet goes with them.
    const sim = newSim(fixedFleet); // 20 servers
    run(sim, 10_000);
    for (let n = 19; n >= 8; n--) {
      sim.cfg.servers.count = n;
      sim.applyStructure();
    }
    expect(states(sim)).toEqual({ healthy: 8, booting: 0, draining: 12 });
    run(sim, 120_000); // the drains finish; nothing is replaced past the new baseline
    expect(states(sim)).toEqual({ healthy: 8, booting: 0, draining: 0 });
    expect(sim.liveCount()).toBe(8);
  });

  it('raised while servers are still draining, lands on the new size', () => {
    const sim = newSim(fixedFleet);
    run(sim, 10_000);
    sim.cfg.servers.count = 10;
    sim.applyStructure(); // 10 draining
    sim.cfg.servers.count = 14;
    sim.applyStructure(); // back up before they are gone
    expect(states(sim)).toEqual({ healthy: 10, booting: 4, draining: 10 });
    run(sim, 600_000);
    expect(states(sim)).toEqual({ healthy: 14, booting: 0, draining: 0 });
  });

  it('is only a baseline: autoscale grows the fleet past it and does not scale back in', () => {
    // 8 servers cannot carry the load, so reactive autoscale adds to them …
    const sim = newSim((c) => {
      c.servers.bootMs = 30_000;
      c.servers.warmupMs = 0;
    });
    run(sim, 10_000);
    sim.cfg.servers.count = 8;
    sim.applyStructure();
    run(sim, 900_000);
    const grown = sim.liveCount();
    expect(sim.cfg.servers.count).toBe(8);
    expect(grown).toBeGreaterThan(8);
    // … and the extra servers stay when the load that called for them is gone.
    sim.cfg.traffic.baseRatePerSec = 2000;
    sim.applyTraffic();
    run(sim, 900_000);
    expect(sim.liveCount()).toBe(grown);
  });
});

describe('large fleets', () => {
  it('a fleet well past 50 servers runs, and the delivery rule still holds', () => {
    // 150 smaller servers carrying the baseline's 30k, 20 IPs per answer.
    const tune = (c: DnsSimulationConfig) => {
      c.servers.count = 150;
      c.servers.capacityPerSec = 200;
      c.scaling.minServers = 150;
      c.scaling.maxServers = 200;
      c.clients.cohorts = 60;
    };
    const perClient = dnsOnlySim('subset', tune);
    const shared = dnsOnlySim('intermediary-cache', tune);
    run(perClient, 300_000);
    run(shared, 300_000);
    expect(perClient.serverViews().length).toBe(150);
    // 60 cohorts drawing 20 of 150 each cover nearly the whole fleet …
    expect(mean(inUseBetween(perClient, 60_000, 300_000))).toBeGreaterThan(140);
    // … one shared draw still names just 20 of them: 4k of capacity for 18k offered.
    expect(Math.min(...inUseBetween(shared, 60_000, 300_000))).toBe(20);
    expect(availBetween(shared, 60_000, 300_000)).toBeLessThan(0.3);
    const v = shared.dnsView();
    expect(v.deployedCapacity).toBeGreaterThan(v.reachableCapacity * 5);
  });

  it('scales out and takes manual adds above 50', () => {
    const sim = newSim((c) => {
      c.servers.count = 120;
      c.servers.capacityPerSec = 250;
      c.servers.bootMs = 30_000;
      c.scaling.autoScaleEnabled = false;
      c.scaling.maxServers = 200;
    });
    run(sim, 5000);
    sim.addServers(10);
    run(sim, 200_000);
    expect(sim.serverViews().filter((s) => s.state === 'healthy').length).toBe(130);
    expect(sim.dnsView().advertisedCount).toBe(130);
  });
});

describe('presets', () => {
  it('every preset runs without producing NaN or negative flows', () => {
    for (const p of DNS_PRESETS) {
      const sim = new DnsSimulation(cloneDnsConfig(p.config));
      run(sim, 60_000);
      const t = sim.metrics.totals;
      expect(Number.isFinite(t.served)).toBe(true);
      expect(Number.isFinite(t.offered)).toBe(true);
      expect(t.served).toBeGreaterThanOrEqual(-1e-9);
      expect(sim.metrics.lifetimeAvailability()).toBeLessThanOrEqual(1 + 1e-9);
    }
  });
});
