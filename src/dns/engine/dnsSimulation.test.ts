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
 * a fixed record order in front of truncating clients.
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

/** Servers taking traffic, sampled at each closed bucket in [fromMs, toMs). */
function inUseBetween(sim: DnsSimulation, fromMs: number, toMs: number): number[] {
  return sim.metrics.buckets.filter((b) => b.time >= fromMs && b.time < toMs).map((b) => b.inUseCount);
}

const mean = (xs: number[]) => xs.reduce((a, x) => a + x, 0) / Math.max(1, xs.length);

/** Mean load of the healthy servers matching `pick`. */
function meanLoad(sim: DnsSimulation, pick: (s: ReturnType<DnsSimulation['serverViews']>[number]) => boolean): number {
  return mean(sim.serverViews().filter((s) => s.state === 'healthy' && pick(s)).map((s) => s.load));
}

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
    const sim = deliverySim('subset');
    run(sim, 300_000);
    expect(Math.min(...inUseBetween(sim, 60_000, 300_000))).toBeGreaterThanOrEqual(48);
    expect(availBetween(sim, 60_000, 300_000)).toBeGreaterThan(0.99);
  });

  it('a caching intermediary pins every client to the one answer it holds', () => {
    // Same fleet, same 20-of-50 answers — but one answer replayed to everybody.
    const cached = deliverySim('intermediary-cache');
    const direct = deliverySim('subset');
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
    const sim = deliverySim('intermediary-cache');
    const answers = new Set<string>();
    let refreshes = 0;
    let last = sim.dnsView().delivery.lastRefreshAt;
    for (let t = 0; t < 300; t++) {
      run(sim, 1000);
      const v = sim.dnsView().delivery;
      expect(v.cachedAnswer.length).toBe(20);
      answers.add(v.cachedAnswer.join(','));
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
    const sim = deliverySim('intermediary-cache', (c) => {
      c.delivery.answerSize = 0;
    });
    run(sim, 300_000);
    expect(Math.min(...inUseBetween(sim, 60_000, 300_000))).toBe(50);
    expect(availBetween(sim, 60_000, 300_000)).toBeGreaterThan(0.99);
  });

  it('answers carrying the full zone TTL let clients straddle two cached answers', () => {
    const lockstep = deliverySim('intermediary-cache');
    const drifting = deliverySim('intermediary-cache', (c) => {
      c.delivery.passRemainingTtl = false;
    });
    run(lockstep, 300_000);
    run(drifting, 300_000);
    // Clients on their own TTL clocks hold the previous answer while others
    // already hold the next, so more servers are in use at once.
    expect(mean(inUseBetween(drifting, 60_000, 300_000))).toBeGreaterThan(mean(inUseBetween(lockstep, 60_000, 300_000)) + 5);
  });
});

describe('delivery: load-balancer pools', () => {
  it('splits the fleet into pools of the answer size', () => {
    const sim = deliverySim('lb-pools');
    const pools = sim.dnsView().delivery.pools;
    expect(pools.map((p) => p.size)).toEqual([20, 20, 10]);
    expect(pools.every((p) => p.answering)).toBe(true);
  });

  it('random steering weights pools equally, so the small pool runs hottest', () => {
    const sim = deliverySim('lb-pools');
    run(sim, 300_000);
    // A third of the traffic onto a fifth of the servers.
    const small = meanLoad(sim, (s) => s.pool === 2);
    const large = meanLoad(sim, (s) => s.pool !== 2);
    expect(small).toBeGreaterThan(large * 1.4);
  });

  it('failover steering sends everything to the first pool and leaves the rest on standby', () => {
    const sim = deliverySim('lb-pools', (c) => {
      c.delivery.steering = 'failover';
    });
    run(sim, 300_000);
    expect(sim.dnsView().delivery.pools.map((p) => p.answering)).toEqual([true, false, false]);
    expect(Math.max(...inUseBetween(sim, 60_000, 300_000))).toBe(20);
    expect(meanLoad(sim, (s) => s.pool !== 0)).toBe(0);
    expect(availBetween(sim, 60_000, 300_000)).toBeLessThan(0.75);
  });

  it('failover moves to the next pool once the first has no healthy endpoint', () => {
    // Two pools of two. Scaling in by two retires the two oldest servers —
    // exactly the first pool — so the load balancer has to move on.
    const sim = deliverySim('lb-pools', (c) => {
      c.delivery.steering = 'failover';
      c.delivery.answerSize = 2;
      c.servers.count = 4;
      c.servers.capacityPerSec = 30_000;
      c.scaling.autoScaleEnabled = false;
      c.scaling.minServers = 1;
    });
    run(sim, 30_000);
    expect(sim.dnsView().delivery.pools.map((p) => p.answering)).toEqual([true, false]);
    const standby = sim.serverViews().filter((s) => s.pool === 1);
    expect(standby.every((s) => s.assignedRate === 0)).toBe(true);

    sim.cfg.servers.count = 2;
    sim.applyStructure();
    run(sim, 150_000); // a Lambda run to pull the retired endpoints, then TTLs to move clients
    const answering = sim.dnsView().delivery.pools.filter((p) => p.answering).map((p) => p.index);
    expect(answering).toEqual([1]);
    expect(sim.metrics.events.some((e) => e.message.includes('answering from pool 2'))).toBe(true);
    const inService = sim.serverViews().filter((s) => s.assignedRate > 0);
    expect(inService.map((s) => s.id).sort()).toEqual(standby.map((s) => s.id).sort());
    expect(availBetween(sim, 150_000, 180_000)).toBeGreaterThan(0.99);
  });

  it('a new pool size regroups the fleet live', () => {
    const sim = deliverySim('lb-pools');
    run(sim, 10_000);
    sim.cfg.delivery.answerSize = 25;
    sim.applyStructure();
    expect(sim.dnsView().delivery.pools.map((p) => p.size)).toEqual([25, 25]);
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
    const fixed = deliverySim('truncated');
    const shuffled = deliverySim('truncated', (c) => {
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

describe('delivery leaves the default model untouched', () => {
  it('every client still gets every advertised record', () => {
    const sim = newSim();
    run(sim, 120_000);
    const v = sim.dnsView();
    expect(v.delivery.active).toBe(false);
    for (const c of sim.clientViews()) if (!c.pinned) expect(c.cachedSet.length).toBe(v.advertisedCount);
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
