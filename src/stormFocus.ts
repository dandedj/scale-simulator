/** Presentation modes within Connection Storm; each starts from real engine presets. */
import { EXPERIMENTS, PRESETS } from './engine/presets';
import { LINK_KEYS } from './deeplink';

export type StormFocusId = 'surge' | 'kernel' | 'locks' | 'bidder';

export interface StormFocus {
  id: StormFocusId;
  label: string;
  description: string;
  startHint: string;
  defaultPreset: string;
  presets: string[];
  experiments: string[];
  openGroup: string;
}

export const STORM_FOCUSES: StormFocus[] = [
  {
    id: 'surge', label: 'Traffic surges',
    description: 'A burst of traffic can turn timeouts into a sustained reconnect storm. Compare TLS limits, accept-rate shedding, and session resumption.',
    startHint: 'Start at steady load, then press PULSE. Watch timeouts, TLS handshakes, CPU, and recovery after the surge.',
    defaultPreset: 'unbounded',
    presets: ['unbounded', 'early-shed', 'rate-limited', 'well-tuned'],
    experiments: ['open-vs-shed', 'open-vs-rate', 'shed-vs-tuned'],
    openGroup: 'RTB Fabric',
  },
  {
    id: 'kernel', label: 'Kernel limits',
    description: 'A shallow accept queue or file-descriptor ceiling can fail before application limits. Compare kernel drops with the same Fabric running without those ceilings.',
    startHint: 'Start, then press PULSE. Watch drop·acceptq, EMFILE, queue depth, and TLS pressure as kernel limits bite.',
    defaultPreset: 'kernel-bound',
    presets: ['unbounded', 'kernel-bound'],
    experiments: ['open-vs-kernel'],
    openGroup: 'RTB Fabric',
  },
  {
    id: 'locks', label: 'Lock contention',
    description: 'A shared mutex can raise latency even with CPU to spare. Explore how serialization and representative throughput limit recovery.',
    startHint: 'Start and watch LOCK CONTENTION beside CPU. Press PULSE or raise Representative QPS to saturate the lock.',
    defaultPreset: 'lock-bound', presets: ['lock-bound'], experiments: [],
    openGroup: 'Locks (contention)',
  },
  {
    id: 'bidder', label: 'Bidder circuit breaker',
    description: 'A stalled bidder causes timeouts and new TLS handshakes. A per-bidder circuit in RTB Fabric returns HTTP 503 during cooldown so connections remain reusable.',
    startHint: 'Start, then STALL a bidder in Bidder health. Watch its circuit open; RESTORE it to test the recovery probe.',
    defaultPreset: 'bidder-breaker',
    presets: ['bidder-unprotected', 'bidder-breaker'], experiments: ['bidder-breaker'],
    openGroup: 'Bidder circuit breaker',
  },
];

export function stormFocusById(id: string | null): StormFocus | undefined {
  return STORM_FOCUSES.find((focus) => focus.id === id);
}

/** Older scenario links have no focus parameter; keep their exact configurations. */
export function resolveStormFocusLink(params: URLSearchParams): {
  focus: StormFocus;
  compare: boolean;
  a: string;
  b: string;
} {
  const compare = params.get(LINK_KEYS.compare) === '1';
  const idA = params.get(LINK_KEYS.scenario);
  const idB = compare ? params.get(LINK_KEYS.scenarioB) : null;
  const explicit = stormFocusById(params.get(LINK_KEYS.focus));
  const scenarios = [idA, idB];
  // Shared baselines such as Wide open don't override a specialized pane.
  const inferred = STORM_FOCUSES.slice(1).find((focus) => scenarios.includes(focus.defaultPreset)
    || (focus.id === 'bidder' && scenarios.includes('bidder-unprotected')));
  const focus = explicit ?? inferred ?? STORM_FOCUSES[0];
  const pair = compare && explicit ? EXPERIMENTS.find((e) => e.id === focus.experiments[0]) : undefined;
  const known = (id: string | null, fallback: string) =>
    id && PRESETS.some((p) => p.id === id) ? id : fallback;
  return {
    focus, compare,
    a: known(idA, pair?.a ?? (explicit ? focus.defaultPreset : PRESETS[0].id)),
    b: known(idB, pair?.b ?? (explicit ? focus.defaultPreset : PRESETS[0].id)),
  };
}
