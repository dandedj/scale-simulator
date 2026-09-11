import { describe, expect, it } from 'vitest';
import { applyOverrides, encode } from './deeplink';
import { baseConfig, presetById } from './engine/presets';
import { resolveStormFocusLink } from './stormFocus';

describe('Connection Storm focus links', () => {
  it('opens traffic surges by default, with bidder protection disabled', () => {
    const link = resolveStormFocusLink(new URLSearchParams());
    expect(link.focus.id).toBe('surge');
    expect(presetById(link.a).config.downstreamPool.circuitBreakerEnabled).toBe(false);
    expect(link.compare).toBe(false);
  });

  it.each([
    ['bidder-breaker', 'bidder'],
    ['bidder-unprotected', 'bidder'],
    ['kernel-bound', 'kernel'],
    ['lock-bound', 'locks'],
    ['rate-limited', 'surge'],
  ])('keeps the configuration in an older %s link and selects its focus', (scenario, focus) => {
    const link = resolveStormFocusLink(new URLSearchParams({ s: scenario }));
    expect(link.a).toBe(scenario);
    expect(link.focus.id).toBe(focus);
  });

  it('recognizes the specialized pane in an older comparison link', () => {
    const link = resolveStormFocusLink(new URLSearchParams('s=unbounded&cmp=1&s2=kernel-bound'));
    expect(link.focus.id).toBe('kernel');
    expect([link.a, link.b]).toEqual(['unbounded', 'kernel-bound']);
  });

  it('focus-only links load an appropriate single scenario or comparison pair', () => {
    const single = resolveStormFocusLink(new URLSearchParams('focus=bidder'));
    expect(presetById(single.a).config.downstreamPool.circuitBreakerEnabled).toBe(true);
    const comparison = resolveStormFocusLink(new URLSearchParams('focus=bidder&cmp=1'));
    expect(presetById(comparison.a).config.downstreamPool.circuitBreakerEnabled).toBe(false);
    expect(presetById(comparison.b).config.downstreamPool.circuitBreakerEnabled).toBe(true);
    const kernel = resolveStormFocusLink(new URLSearchParams('focus=kernel&cmp=1'));
    expect(presetById(kernel.a).config.fabric.acceptQueueEnabled).toBe(false);
    expect(presetById(kernel.b).config.fabric.acceptQueueEnabled).toBe(true);
  });

  it('round-trips focus independently from scenario and per-pane tuning', () => {
    const params = new URLSearchParams(encode({
      mode: 'storm', focus: 'kernel', compare: true,
      scenario: 'unbounded', scenarioB: 'kernel-bound',
      overridesB: { 'fabric.acceptQueueDepth': 8 },
    }));
    const link = resolveStormFocusLink(params);
    expect(link.focus.id).toBe('kernel');
    expect([link.a, link.b]).toEqual(['unbounded', 'kernel-bound']);
    const b = structuredClone(presetById(link.b).config);
    applyOverrides(b, params, 'b.');
    expect(b.fabric.acceptQueueDepth).toBe(8);
    const cfg = baseConfig();
    const before = structuredClone(cfg);
    applyOverrides(cfg, new URLSearchParams('focus=bidder'));
    expect(cfg).toEqual(before);
  });

  it('ignores stale focus ids and an inactive second pane without changing valid presets', () => {
    const link = resolveStormFocusLink(new URLSearchParams('focus=missing&s=rate-limited&s2=bidder-breaker'));
    expect(link.focus.id).toBe('surge');
    expect(link.a).toBe('rate-limited');
    const fallback = resolveStormFocusLink(new URLSearchParams('focus=missing&s=missing'));
    expect(fallback.focus.id).toBe('surge');
    expect(fallback.a).toBe('unbounded');
  });
});
