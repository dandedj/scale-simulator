import { describe, expect, it } from 'vitest';
import { applyOverrides, applyPath, diff, encode } from '../../deeplink';
import { baseTokioConfig, describeTokioOptions, normalizeTokioConfig, TOKIO_PRESETS, tokioPreset } from './config';
import { TokioSimulation } from './simulation';

function run(id: string, duration = 8000): TokioSimulation {
  const sim = new TokioSimulation(tokioPreset(id).config);
  sim.step(duration); return sim;
}

describe('Tokio task scheduling', () => {
  it('releases a thread during Pending I/O and only polls after readiness', () => {
    const sim = new TokioSimulation({ ...baseTokioConfig(), connectionsPerSec: 100, localThreads: 1, backgroundPerSec: 0, heavyEveryMs: 0, requestCpuMs: 4, ioMs: 100, writeWaitMs: 0, networkMs: 0 });
    sim.step(16);
    const request = [...sim.runtimes[1].tasks.values()].find(t => t.kind === 'request')!;
    expect(request.state).toBe('io');
    expect(sim.runtimes[1].workers[0].task).toBeNull();
    sim.step(97);
    expect(sim.completed).toBe(0);
    sim.step(5);
    expect(sim.completed).toBe(1);
  });

  it('an inline long poll prevents other tasks on that thread from running', () => {
    const sim = new TokioSimulation({ ...baseTokioConfig(), heavyMode: 'inline', heavyEveryMs: 0 });
    sim.injectHeavy(); sim.step(200);
    expect(sim.runtimes[1].workers[0].task?.kind).toBe('heavy');
    expect(sim.runtimes[1].completed).toBe(0);
    expect(sim.runtimes[2].completed).toBeGreaterThan(0);
    expect(sim.accepted).toBeGreaterThan(0);
    expect(sim.runtimes[1].channel.length).toBeGreaterThan(0);
    sim.step(300);
    expect(sim.runtimes[1].completed).toBeGreaterThan(0);
  });

  it('offloaded work frees the caller thread and wakes the owning runtime', () => {
    const sim = new TokioSimulation({ ...baseTokioConfig(), heavyMode: 'offload', heavyEveryMs: 0, heavyMs: 400, blockingThreads: 1 });
    sim.injectHeavy(); sim.injectHeavy(); sim.step(200);
    expect(sim.blocking[0].task?.runtime).toBe(1);
    expect(sim.blockingQueue).toHaveLength(1);
    expect(sim.runtimes[1].completed).toBeGreaterThan(0);
    expect(sim.heavyCompleted).toBe(0);
    sim.step(650);
    expect(sim.heavyCompleted).toBe(2);
    expect(sim.blocking[0].task).toBeNull();
    expect(sim.blockingQueue).toHaveLength(0);
  });

  it('reports readiness delay while the driver is still stuck behind a long poll', () => {
    const sim = new TokioSimulation({ ...baseTokioConfig(), heavyMode: 'inline', heavyEveryMs: 0 });
    sim.step(50); sim.injectHeavy(); sim.step(100);
    expect(sim.runtimes[1].ioReady.some(t => t.wakeAt !== null)).toBe(true);
    expect(sim.maxWakeDelay).toBeGreaterThan(60);
    expect(sim.runtimes[1].completed).toBe(0);
  });

  it('cooperative chunks reduce wake delay without removing heavy work', () => {
    const inline = run('local-blocked'); const yielding = run('hybrid'); const offload = run('offloaded');
    expect(inline.maxWakeDelay).toBeGreaterThan(150);
    expect(yielding.maxWakeDelay).toBeLessThan(30);
    expect(offload.maxWakeDelay).toBeLessThan(10);
    expect(yielding.heavyCompleted).toBe(inline.heavyCompleted);
    expect(offload.heavyCompleted).toBe(inline.heavyCompleted);
  });

  it('blocking the only global worker starves accepts while a second worker can serve them', () => {
    const config = { ...tokioPreset('global-blocked').config, heavyEveryMs: 0 };
    const one = new TokioSimulation(config);
    const two = new TokioSimulation({ ...config, globalThreads: 2 });
    one.injectHeavy(); two.injectHeavy(); one.step(200); two.step(200);
    expect(one.accepted).toBe(0);
    expect(one.backlog.length).toBeGreaterThan(0);
    expect(two.accepted).toBeGreaterThan(10);
    expect(two.completed).toBeGreaterThan(0);
  });

  it('isolates ownership and never polls a task concurrently on two workers', () => {
    const sim = new TokioSimulation(tokioPreset('shared').config);
    for (let i = 0; i < 1000; i++) {
      sim.step(2);
      const running = sim.runtimes.flatMap(r => r.workers.flatMap(w => w.task ? [w.task.id] : []));
      expect(new Set(running).size).toBe(running.length);
      for (const [ri, r] of sim.runtimes.entries()) {
        expect([...r.tasks.values()].every(t => t.runtime === ri)).toBe(true);
        expect(new Set(r.ready.map(t => t.id)).size).toBe(r.ready.length);
      }
    }
  });

  it('uneven dispatch cannot use idle capacity in another runtime', () => {
    const hot = run('hot-local'); const shared = run('shared');
    expect(hot.runtimes[1].channel.length).toBeGreaterThan(0);
    expect(hot.handoffDrops).toBeGreaterThan(0);
    expect(shared.completed).toBeGreaterThan(hot.completed);
    expect(shared.handoffDrops).toBe(0);
  });
});

describe('Tokio model invariants', () => {
  it.each(TOKIO_PRESETS)('$id conserves every connection across all stages', preset => {
    const sim = new TokioSimulation(preset.config);
    for (let i = 0; i < 500; i++) {
      sim.step(23);
      expect(sim.offered).toBe(sim.completed + sim.kernelDrops + sim.handoffDrops + sim.inFlight);
      expect(sim.backlog.length).toBeLessThanOrEqual(sim.cfg.backlogLimit);
      for (const r of sim.runtimes) {
        expect(r.active).toBeGreaterThanOrEqual(0);
        expect(r.active).toBeLessThanOrEqual(sim.cfg.activeLimit);
        expect(r.channel.length).toBeLessThanOrEqual(sim.cfg.channelLimit);
      }
    }
  });

  it('bounds queues and rejects work at explicit admission limits under overload', () => {
    const sim = new TokioSimulation({ ...baseTokioConfig(), globalThreads: 1, connectionsPerSec: 400, backgroundPerSec: 400, heavyMode: 'inline', heavyTarget: 'global', heavyMs: 1000, heavyEveryMs: 100, activeLimit: 4, channelLimit: 2, backlogLimit: 3 });
    sim.step(30000);
    expect(sim.kernelDrops).toBeGreaterThan(0);
    expect(sim.skippedJobs).toBeGreaterThan(0);
    expect(sim.offered).toBe(sim.completed + sim.kernelDrops + sim.handoffDrops + sim.inFlight);
    expect(sim.buckets.length).toBeLessThanOrEqual(100);
    expect(sim.trace.length).toBeLessThanOrEqual(80);
    expect(sim.spans.every(s => s.end >= sim.now - 1200)).toBe(true);
    expect(sim.runtimes[0].tasks.size).toBeLessThanOrEqual(14);
  });

  it('replays identically across different animation frame sizes', () => {
    const a = new TokioSimulation(tokioPreset('local-blocked').config);
    const b = new TokioSimulation(tokioPreset('local-blocked').config);
    a.step(8000); for (let i = 0; i < 800; i++) b.step(10);
    expect(a.buckets).toEqual(b.buckets);
    expect(a.trace).toEqual(b.trace);
    expect(a.completed).toBe(b.completed);
    expect(a.spans).toEqual(b.spans);
  });

  it('clamps bad links and validates enums before constructing resources', () => {
    const cfg = baseTokioConfig();
    applyOverrides(cfg, new URLSearchParams('globalThreads=-500&localThreads=999999&heavyEveryMs=-1&connectionsPerSec=1e300&topology=bogus&heavyMode=unknown'));
    const valid = normalizeTokioConfig(cfg);
    expect(valid.globalThreads).toBe(1); expect(valid.localThreads).toBe(6);
    expect(valid.connectionsPerSec).toBe(400); expect(valid.heavyEveryMs).toBe(0);
    expect(valid.topology).toBe('hybrid'); expect(valid.heavyMode).toBe('cooperative');
    expect(() => new TokioSimulation(cfg).step(100)).not.toThrow();
  });

  it('round trips both panes and publishes only usable option paths', () => {
    const a = { ...baseTokioConfig(), globalThreads: 4 };
    const b = { ...tokioPreset('offloaded').config, blockingThreads: 3 };
    const query = encode({ mode: 'tokio', scenario: 'hybrid', scenarioB: 'offloaded', compare: true,
      overrides: diff(baseTokioConfig(), a), overridesB: diff(tokioPreset('offloaded').config, b) });
    const restoredA = baseTokioConfig(); const restoredB = structuredClone(tokioPreset('offloaded').config);
    applyOverrides(restoredA, new URLSearchParams(query)); applyOverrides(restoredB, new URLSearchParams(query), 'b.');
    expect(restoredA).toEqual(a); expect(restoredB).toEqual(b);
    for (const option of describeTokioOptions()) expect(applyPath(baseTokioConfig(), option.path!, option.value)).toBe(true);
  });
});
