import { describe, expect, it } from 'vitest';
import { baseTokioConfig, tokioPreset } from './config';
import { REQUEST_STAGES, requestSummary } from './request';
import { TokioSimulation } from './simulation';

const quiet = () => ({ ...baseTokioConfig(), connectionsPerSec: 0, backgroundPerSec: 0, heavyEveryMs: 0 });

describe('a followed request', () => {
  it('follows accept, handoff, both I/O waits, write, and client delivery with exact latency accounting', () => {
    const sim = new TokioSimulation(quiet());
    const trace = sim.injectRequest(); sim.step(300);
    expect(trace.outcome).toBe('complete');
    expect(trace.events.map(e => e.stage)).toEqual([
      'backlog', 'acceptReady', 'accept', 'handoff', 'channel', 'receive', 'requestReady', 'request',
      'io', 'driver', 'resumeReady', 'response', 'write', 'writeDriver', 'writeReady', 'flush', 'wire', 'complete',
    ]);
    expect(trace.destination).toBe(1); expect(trace.driver).toBe(1);
    expect(trace.crossThreadMessages).toBe(1); expect(trace.controlBytes).toBe(64);
    const summary = requestSummary(trace, sim.now);
    expect(Object.values(summary.costs).reduce((n, v) => n + v, 0)).toBeCloseTo(summary.elapsed);
    expect(summary.costs.cpu).toBeCloseTo(1 + 0.5 + sim.cfg.requestCpuMs + 0.25);
    expect(summary.costs.io).toBeCloseTo(sim.cfg.ioMs + sim.cfg.writeWaitMs);
    expect(summary.costs.coordination).toBeCloseTo(sim.cfg.handoffDelayMs);
    expect(summary.costs.network).toBeCloseTo(sim.cfg.networkMs);
    const retained = JSON.stringify(trace);
    sim.step(10000);
    expect(JSON.stringify(trace)).toBe(retained);
    expect(sim.tracked).toBe(trace);
    expect(sim.offered).toBe(1); // automatic probe must not replace a manual one
  });

  it('warms up a busy workload, then traces an ordinary request without a priority boost', () => {
    const sim = new TokioSimulation(tokioPreset('request-under-load').config);
    sim.step(999); expect(sim.tracked).toBeNull();
    sim.step(2001);
    const trace = sim.tracked!;
    expect(trace.arrived).toBe(1000); expect(trace.id).toBeGreaterThan(200);
    expect(trace.outcome).toBe('complete');
    expect(trace.events.some(e => e.competing > 2)).toBe(true);
    expect(requestSummary(trace, sim.now).costs.queue).toBeGreaterThan(20);
    expect(sim.completed).toBeGreaterThan(200);
  });

  it('keeps every task on its core when the accept driver sends cross-runtime wakeups', () => {
    const sim = new TokioSimulation({ ...quiet(), socketDriver: 'accept' });
    const trace = sim.injectRequest(); sim.step(300);
    expect(trace.driver).toBe(0); expect(trace.destination).toBe(1);
    expect(trace.crossThreadMessages).toBe(3);
    expect(trace.events.filter(e => e.stage === 'wake' || e.stage === 'writeWake')).toHaveLength(2);
    expect(trace.events.filter(e => ['request', 'response', 'flush'].includes(e.stage)).every(e => e.runtime === 1)).toBe(true);
    expect(trace.events.filter(e => e.stage === 'driver' || e.stage === 'writeDriver').every(e => e.runtime === 0)).toBe(true);
    expect(requestSummary(trace, sim.now).costs.coordination).toBeCloseTo(sim.cfg.handoffDelayMs * 3);
  });

  it('shows a remote accept driver starving while the request core is available', () => {
    const sim = new TokioSimulation({ ...quiet(), globalThreads: 1, socketDriver: 'accept', heavyTarget: 'global', heavyMode: 'inline' });
    const trace = sim.injectRequest(); sim.step(20); sim.injectHeavy(); sim.step(100);
    expect(trace.events.at(-1)?.stage).toBe('driver');
    expect(sim.runtimes[1].workers[0].task).toBeNull();
    expect(sim.runtimes[0].ioReady).toHaveLength(1);
    expect(sim.maxWakeDelay).toBeGreaterThan(40);
    sim.step(500);
    const index = trace.events.findIndex(e => e.stage === 'driver');
    expect(trace.events[index + 1].time - trace.events[index].time).toBeGreaterThan(150);
    expect(trace.outcome).toBe('complete');
  });

  it('does not give a traced request priority over requests already in the channel', () => {
    const sim = new TokioSimulation({ ...quiet(), localThreads: 1, heavyMode: 'inline' });
    sim.injectHeavy(); sim.injectRequest(); sim.step(2);
    const second = sim.injectRequest(); sim.step(10);
    expect(second.events.find(e => e.stage === 'channel')?.ahead).toBe(1);
    sim.step(500);
    expect(second.outcome).toBe('complete');
    expect(requestSummary(second, sim.now).costs.queue).toBeGreaterThan(200);
  });

  it('records rejection and releases memory when a full channel rejects the probe', () => {
    const sim = new TokioSimulation({ ...quiet(), localThreads: 1, channelLimit: 1, heavyMode: 'inline' });
    sim.injectHeavy(); sim.injectRequest(); sim.step(2);
    const trace = sim.injectRequest(); sim.step(2);
    expect(trace.outcome).toBe('dropped');
    expect(trace.events.at(-1)?.retainedKiB).toBe(0);
    expect(trace.events.some(e => e.stage === 'request')).toBe(false);
    expect(sim.offered).toBe(sim.completed + sim.kernelDrops + sim.handoffDrops + sim.inFlight);
  });

  it('does not run receive before a zero-delay handoff is published', () => {
    const sim = new TokioSimulation({ ...quiet(), handoffDelayMs: 0, topology: 'shared' });
    const trace = sim.injectRequest(); sim.step(200);
    const stages = trace.events.map(e => e.stage);
    expect(stages.indexOf('channel')).toBeLessThan(stages.indexOf('receive'));
    expect(trace.crossThreadMessages).toBe(0);
  });

  it('records the same trace across animation frame sizes and bounds replaced traces', () => {
    const a = new TokioSimulation(tokioPreset('request-under-load').config);
    const b = new TokioSimulation(tokioPreset('request-under-load').config);
    a.step(3000); for (let i = 0; i < 300; i++) b.step(10);
    expect(a.tracked).toEqual(b.tracked);
    for (let i = 0; i < 100; i++) a.injectRequest();
    expect([...a.connections.values()].filter(c => c.journey)).toHaveLength(a.tracked?.outcome === 'active' ? 1 : 0);
    expect(a.tracked!.events.length).toBeLessThanOrEqual(Object.keys(REQUEST_STAGES).length);
  });
});

describe('request memory and core ownership', () => {
  it('retains future and request buffer during Pending, overlaps response memory, and releases app memory before delivery', () => {
    const sim = new TokioSimulation({ ...quiet(), ioMs: 100, writeWaitMs: 100, networkMs: 100 });
    const before = sim.memory();
    const trace = sim.injectRequest(); sim.step(50);
    expect(trace.events.at(-1)?.stage).toBe('io');
    expect(trace.events.at(-1)?.retainedKiB).toBe(1 + sim.cfg.taskStateKiB + sim.cfg.requestBufferKiB);
    expect(sim.runtimes[1].workers[0].task).toBeNull();
    expect(sim.memory().heapKiB - before.heapKiB).toBe(67);
    sim.step(100);
    expect(trace.events.at(-1)?.stage).toBe('write');
    expect(sim.memory().heapKiB - before.heapKiB).toBe(99);
    sim.step(100);
    expect(trace.events.at(-1)?.stage).toBe('wire');
    expect(sim.memory().heapKiB).toBe(before.heapKiB);
    expect(sim.memory().kernelKiB).toBe(16);
    expect(sim.completed).toBe(0);
    sim.step(100);
    expect(sim.memory()).toEqual(before);
    expect(sim.completed).toBe(1);
  });

  it('counts handoff descriptors, not a copy of the request payload', () => {
    const sim = new TokioSimulation({ ...quiet(), heavyMode: 'inline', requestBufferKiB: 1024 });
    sim.injectHeavy(); const trace = sim.injectRequest(); sim.step(10);
    expect(trace.events.at(-1)?.stage).toBe('channel');
    expect(trace.events.at(-1)?.retainedKiB).toBe(1 + 64 / 1024);
    expect(sim.memory().runtimes[1].buffersKiB).toBe(0);
    expect(trace.controlBytes).toBe(64);
  });

  it('more cores duplicate local state, and cache budget is not counted as RAM allocation', () => {
    const one = new TokioSimulation({ ...quiet(), localThreads: 1 });
    const three = new TokioSimulation({ ...quiet(), localThreads: 3 });
    expect(three.memory().heapKiB - one.memory().heapKiB).toBe(2 * (256 + one.cfg.coreStateKiB));
    const largeCache = new TokioSimulation({ ...quiet(), cacheBudgetKiB: 8192 });
    expect(largeCache.memory()).toEqual(three.memory());
  });
});
