/**
 * DNS load-distribution scenarios.
 *
 * Every scenario shares one offered-load shape (the Traffic group) so switching
 * scenarios — or comparing two side by side — isolates the fabric-side
 * difference, the way the storm presets isolate the fabric. The lesson emerges
 * when the operator drives an event: kill a server, ramp the traffic, or pulse.
 *
 * Defaults are demo-scaled but keep the ratios that matter: a server boots in
 * ~5 min, RTB Fabric's publisher Lambda updates the record set every ~1 min,
 * and a cohort caches a resolution for ~1 min. The fleet serves 30k req/s; the
 * steady offer is 18k (60%) and a pulse/ramp peak of 45k exceeds total capacity
 * — so a big enough surge has irreducible loss no matter how it is distributed.
 *
 * The delivery scenarios need no event to show their lesson: who answers the
 * query, and with how many of the records, decides which servers get traffic
 * from the first second.
 */

import type { DnsPreset, DnsSimulationConfig } from './types';

/** The plain baseline every scenario overrides. Exported for the test harness. */
export function baseConfig(): DnsSimulationConfig {
  return {
    seed: 1337,
    slaTarget: 0.99,
    clients: {
      cohorts: 12,
      heterogeneity: 0.2,
      pinnedFraction: 0.15,
      eksFraction: 0.25,
      coreDnsCacheMs: 30_000,
      nonEdnsFraction: 0,
      truncatedAnswerSize: 20,
      connectionKeepAliveMs: 0,
      rstReResolve: false,
    },
    dns: {
      ttlMs: 60_000,
      ttlJitter: 0.2,
      updateIntervalMs: 60_000,
      propagationMs: 0,
    },
    delivery: {
      mode: 'direct',
      answerSize: 0,
      refreshMs: 60_000,
      passRemainingTtl: true,
      shuffleOrder: true,
    },
    health: {
      unhealthyThreshold: 1,
      healthyThreshold: 1,
      overloadFailsHealth: false,
    },
    servers: {
      count: 20,
      capacityPerSec: 1500,
      capacityJitter: 0.1,
      shedThreshold: 0.9,
      bootMs: 300_000,
      bootJitter: 0.15,
      warmupMs: 60_000,
      drainMs: 30_000,
      autoReplace: true,
      rstShedding: true,
    },
    scaling: {
      autoScaleEnabled: true,
      targetUtilization: 0.7,
      scaleStep: 2,
      cooldownMs: 60_000,
      minServers: 20,
      maxServers: 50,
    },
    traffic: {
      shape: 'steady',
      baseRatePerSec: 18_000,
      peakRatePerSec: 45_000,
      rampDurationMs: 120_000,
    },
    bidders: { count: 4 },
  };
}

function scenario(tune: (c: DnsSimulationConfig) => void): DnsSimulationConfig {
  const c = baseConfig();
  tune(c);
  return c;
}

/**
 * The fleet the delivery scenarios share: 50 smaller servers carrying the same
 * 30k req/s as the baseline's 20, so "20 of 50" is literal and utilization is
 * still ~60% — any loss is the answer's doing, not a capacity shortfall. More
 * cohorts, so a per-query draw has enough draws to average out; and no pinned
 * cohorts, which would sit on their first answer for the whole run and blur
 * which servers the current answer names. Clients keep pooled connections for
 * 90s, so their traffic trails the answers rather than jumping with them.
 */
function deliveryScenario(tune: (c: DnsSimulationConfig) => void): DnsSimulationConfig {
  return scenario((c) => {
    c.servers.count = 50;
    c.servers.capacityPerSec = 600;
    c.scaling.minServers = 50;
    c.scaling.maxServers = 80;
    c.clients.cohorts = 24;
    c.clients.pinnedFraction = 0;
    c.clients.connectionKeepAliveMs = 90_000;
    c.delivery.answerSize = 20;
    tune(c);
  });
}

export const DNS_PRESETS: DnsPreset[] = [
  {
    id: 'steady',
    name: 'Steady state',
    description:
      'Balanced fleet at ~60% utilization, RST shedding on, reactive autoscale on. The calm reference. Pulse it past total capacity (45k > 30k) to see that no distribution scheme keeps 100% — it only decides where the loss lands.',
    config: baseConfig(),
  },
  {
    id: 'no-rst',
    name: 'No RST shedding',
    description:
      'Overloaded servers do NOT shed — the fast loop is off, so excess hitting a hot server is simply lost instead of re-picking another cached IP. Pulse it next to Steady: with RST the surge redistributes, without it availability craters long before DNS can react.',
    config: scenario((c) => {
      c.servers.rstShedding = false;
    }),
  },
  {
    id: 'long-ttl',
    name: 'Long TTL (5 min)',
    description:
      'Clients cache resolutions for 5 minutes. Kill a server: the clients holding its IP keep hammering the black hole until their TTLs expire — a long availability scar. TTL is a failover lever; here it is set against you.',
    config: scenario((c) => {
      c.dns.ttlMs = 300_000;
    }),
  },
  {
    id: 'short-ttl',
    name: 'Short TTL (10 s)',
    description:
      'Clients re-resolve every 10 seconds. Kill a server next to Long TTL: clients clear off the dead IP fast, so the scar is short — at the cost of constant re-resolution churn. Even so, the pinned/JVM cohorts still stick until the run ends.',
    config: scenario((c) => {
      c.dns.ttlMs = 10_000;
    }),
  },
  {
    id: 'eks-coredns',
    name: 'EKS / CoreDNS cache',
    description:
      'A long zone TTL (5 min), but most clients are EKS clusters behind a shared CoreDNS cache (30s). Kill a server: the EKS clusters (⎈) clear off the dead IP in ~30s because CoreDNS caps the TTL, while the direct and pinned clients stay stuck for the full 5 minutes. CoreDNS adds a shared cache tier — for better (it caps long TTLs) and for worse (a whole cluster moves as one).',
    config: scenario((c) => {
      c.dns.ttlMs = 300_000;
      c.clients.eksFraction = 0.6;
      c.clients.pinnedFraction = 0.2;
      c.clients.coreDnsCacheMs = 30_000;
    }),
  },
  {
    id: 'reactive',
    name: 'Reactive autoscale',
    description:
      'A tight fleet (~85% utilization) that scales out reactively. Pulse it: the surge overloads instantly, but new servers take ~5 min to boot + be advertised + be re-resolved — so reactive capacity arrives after the surge is over. Cheap to run, slow to react.',
    config: scenario((c) => {
      c.servers.count = 14;
      c.scaling.autoScaleEnabled = true;
      c.scaling.targetUtilization = 0.7;
      c.scaling.minServers = 14;
    }),
  },
  {
    id: 'headroom',
    name: 'Pre-provisioned headroom',
    description:
      'A larger fleet (~40% utilization) with autoscale off — capacity already in place. Pulse it next to Reactive: headroom absorbs the surge instantly with no dip, but costs more server-seconds steady-state. The availability-vs-cost trade, quantified on both axes.',
    config: scenario((c) => {
      c.servers.count = 30;
      c.scaling.autoScaleEnabled = false;
      c.scaling.minServers = 30;
    }),
  },
  {
    id: 'subset',
    name: 'Subset answers (20 of 50)',
    description:
      'Each answer carries 20 of the 50 IPs, and every client draws its own. No client sees the whole fleet, yet across the draws all 50 servers stay in use at ~60% utilization. The control for the three scenarios after it — same fleet, same answer size, same 90s client keep-alive, different delivery.',
    config: deliveryScenario(() => {}),
  },
  {
    id: 'intermediary-cache',
    name: 'Caching intermediary (60 s)',
    description:
      'A DNS provider in front of the zone fetches one 20-of-50 answer and replays it to every client for 60s, then hands everyone the next 20. Client pools keep connections alive for 90s, so traffic trails across the last couple of answers: about 35 servers carry it, some 16 of them overloaded and shedding, 15 idle. Availability mostly holds, but only because RST re-picks reach the older IPs. Turn Connection keep-alive off: 20 servers, 67%.',
    config: deliveryScenario((c) => {
      c.delivery.mode = 'cache';
    }),
  },
  {
    id: 'lb-pool',
    name: 'DNS load balancer pool',
    description:
      'A DNS-only load balancer (Cloudflare-style, 30s TTL) has one pool, filled by resolving the zone hostname: 20 of the 50 IPs come back, and that pool is what every client is handed until it re-resolves 60s later. Clients drift onto each new pool while 90s of kept-alive connections trail behind — about 40 servers in use, 15 overloaded. Shorten Source refresh to 5s and the fleet fills in; lengthen it and the pool takes everything.',
    config: deliveryScenario((c) => {
      c.delivery.mode = 'lb';
      c.dns.ttlMs = 30_000;
    }),
  },
  {
    id: 'truncated',
    name: 'Truncated / non-EDNS clients',
    description:
      'The intermediary holds all 50 records, but half the clients (✂) lack EDNS0 and TCP retry: 512 bytes of UDP fits about 20. The cached answer reaches everyone in the same order, so every truncated client keeps the same 20 — those servers run at capacity, nearly twice the load of the rest (three times with keep-alive off), and a different 20 take over at each refresh. Turn on Shuffle record order and the skew dissolves.',
    config: deliveryScenario((c) => {
      c.delivery.mode = 'cache';
      c.delivery.answerSize = 0;
      c.delivery.shuffleOrder = false;
      c.clients.nonEdnsFraction = 0.5;
    }),
  },
];

export function dnsPresetById(id: string): DnsPreset {
  const p = DNS_PRESETS.find((p) => p.id === id);
  if (!p) throw new Error(`Unknown DNS preset: ${id}`);
  return p;
}

/** Deep-clone a config so live knob edits never mutate the preset. */
export function cloneDnsConfig(cfg: DnsSimulationConfig): DnsSimulationConfig {
  return structuredClone(cfg);
}
