import type { OptionDoc } from '../../optionDoc';

export interface TokioConfig {
  globalThreads: number;
  localThreads: number;
  topology: 'hybrid' | 'shared';
  connectionsPerSec: number;
  requestCpuMs: number;
  ioMs: number;
  backgroundPerSec: number;
  routing: 'round-robin' | 'hot-first';
  backlogLimit: number;
  channelLimit: number;
  activeLimit: number;
  heavyTarget: 'local' | 'global';
  heavyMode: 'inline' | 'cooperative' | 'offload';
  heavyMs: number;
  heavyEveryMs: number;
  yieldMs: number;
  blockingThreads: number;
  socketDriver: 'local' | 'accept';
  handoffDelayMs: number;
  writeWaitMs: number;
  networkMs: number;
  requestBufferKiB: number;
  responseBufferKiB: number;
  taskStateKiB: number;
  coreStateKiB: number;
  cacheBudgetKiB: number;
}

export const baseTokioConfig = (): TokioConfig => ({
  globalThreads: 2, localThreads: 3, topology: 'hybrid', connectionsPerSec: 80,
  requestCpuMs: 8, ioMs: 60, backgroundPerSec: 40, routing: 'round-robin',
  backlogLimit: 24, channelLimit: 8, activeLimit: 64,
  heavyTarget: 'local', heavyMode: 'cooperative', heavyMs: 240,
  heavyEveryMs: 800, yieldMs: 4, blockingThreads: 2,
  socketDriver: 'local', handoffDelayMs: 0.2, writeWaitMs: 10, networkMs: 5,
  requestBufferKiB: 64, responseBufferKiB: 32, taskStateKiB: 2, coreStateKiB: 128, cacheBudgetKiB: 512,
});

export const TOKIO_PRESETS = [
  { id: 'request-under-load', label: 'Follow a busy request', note: 'Distinct accept runtime → one single-thread runtime per modeled core. At 1 s an ordinary traced request joins 240 connections/s plus background and long-poll work. A 32-slot channel lets it queue behind the burst. Use NEXT STAGE to see exactly why it waits.', config: { ...baseTokioConfig(), connectionsPerSec: 240, backgroundPerSec: 200, channelLimit: 32, heavyMode: 'inline' as const } },
  { id: 'hybrid', label: 'Cooperative work', note: 'The global runtime accepts TCP and runs background tasks. Each dedicated thread drives an independent runtime. Heavy CPU work on local 1 explicitly yields between short chunks.', config: baseTokioConfig() },
  { id: 'local-blocked', label: 'Block one local runtime', note: 'A 240 ms synchronous call occupies local 1 in a single poll. Its I/O continuations and channel receiver wait; other runtimes keep progressing.', config: { ...baseTokioConfig(), heavyMode: 'inline' as const } },
  { id: 'offloaded', label: 'Offload blocking work', note: 'The same heavy work goes through the global runtime’s spawn_blocking handle. The caller awaits its JoinHandle; async threads remain available. The blocking pool still has finite capacity.', config: { ...baseTokioConfig(), heavyMode: 'offload' as const } },
  { id: 'global-blocked', label: 'Block the accept runtime', note: 'One global worker runs both TCP accepts and long synchronous work. The kernel backlog grows while local runtimes may sit idle. Try adding a second global worker.', config: { ...baseTokioConfig(), globalThreads: 1, heavyTarget: 'global' as const, heavyMode: 'inline' as const } },
  { id: 'hot-local', label: 'Uneven local load', note: '80% of accepted work is dispatched to local 1. Idle threads in other runtimes cannot steal its tasks. Change the routing or compare with shared execution.', config: { ...baseTokioConfig(), routing: 'hot-first' as const, requestCpuMs: 18 } },
  { id: 'shared', label: 'Alternative: shared', note: 'Alternative architecture for comparison, not the per-core setup: connection tasks also run on global. Ready tasks can use any worker, but compete with accepts and background work.', config: { ...baseTokioConfig(), topology: 'shared' as const, globalThreads: 5, requestCpuMs: 18, routing: 'hot-first' as const } },
];
export const tokioPreset = (id: string | null) => TOKIO_PRESETS.find(p => p.id === id) ?? TOKIO_PRESETS[0];

type NumericKey = { [K in keyof TokioConfig]: TokioConfig[K] extends number ? K : never }[keyof TokioConfig];
type ChoiceKey = Exclude<keyof TokioConfig, NumericKey>;
interface SettingBase { group: string; label: string; help: string }
export type TokioSetting = SettingBase & (
  { key: NumericKey; min: number; max: number; step: number; unit?: string } |
  { key: ChoiceKey; choices: { value: string; label: string }[] }
);
export const TOKIO_SETTINGS: TokioSetting[] = [
  { group: 'Runtime layout', key: 'topology', label: 'Connection execution', choices: [{ value: 'hybrid', label: 'Per-thread runtimes' }, { value: 'shared', label: 'Global runtime' }], help: 'Application routing: dispatch to independent current-thread runtimes, or spawn connection tasks on the global runtime.' },
  { group: 'Runtime layout', key: 'globalThreads', label: 'Global worker threads', min: 1, max: 8, step: 1, help: 'Workers within one multi-thread runtime. They share runnable work; one task can only be polled by one worker at a time.' },
  { group: 'Runtime layout', key: 'localThreads', label: 'Cores / single-thread runtimes', min: 1, max: 6, step: 1, help: 'One current-thread runtime per modeled core, continuously driven by Runtime::block_on. Core affinity is assumed by this teaching model; Tokio does not pin OS threads automatically. Unused in the shared alternative.' },
  { group: 'Runtime layout', key: 'socketDriver', label: 'Socket I/O driver', choices: [{ value: 'local', label: 'Re-register on destination' }, { value: 'accept', label: 'Keep on accept runtime' }], help: 'Moving a Tokio TcpStream leaves registration on its original driver. into_std / from_std on the destination re-registers it. An origin driver wakes the task across runtimes. Both variants keep request execution on its destination.' },
  { group: 'Runtime layout', key: 'handoffDelayMs', label: 'Cross-thread notification delay', min: 0, max: 10, step: 0.1, unit: 'ms', help: 'Illustrative publication/notification delay per cross-thread handoff or remote wake. Separate from time waiting for a scheduler. Not a measured cache or atomic-operation latency.' },
  { group: 'Runtime layout', key: 'routing', label: 'Dispatch policy', choices: [{ value: 'round-robin', label: 'Round robin' }, { value: 'hot-first', label: '80% to local 1' }], help: 'Your application chooses the destination runtime before sending to its channel. Tokio does not balance between independent runtimes.' },
  { group: 'Traffic & work', key: 'connectionsPerSec', label: 'New connections /s', min: 0, max: 400, step: 10, help: 'Regular deterministic arrivals. Each connection carries one modeled request, then closes; this is not a production throughput benchmark.' },
  { group: 'Traffic & work', key: 'requestCpuMs', label: 'Request CPU', min: 2, max: 40, step: 2, unit: 'ms', help: 'Processing CPU, split equally between the read/process and response polls. Accept, receive/spawn, and the final write poll add separate fixed costs.' },
  { group: 'Traffic & work', key: 'ioMs', label: 'Async I/O wait', min: 0, max: 500, step: 10, unit: 'ms', help: 'External readiness delay. A pending future releases its thread. Its registered driver must process readiness before a wake queues the continuation on the owning runtime.' },
  { group: 'Traffic & work', key: 'writeWaitMs', label: 'Socket write wait', min: 0, max: 500, step: 5, unit: 'ms', help: 'Models a response waiting for socket writability. The future and response buffer remain allocated through the wait. A final 0.25 ms poll hands bytes to the kernel.' },
  { group: 'Traffic & work', key: 'networkMs', label: 'Response delivery', min: 0, max: 500, step: 5, unit: 'ms', help: 'After the final write poll, application allocations are released while the modeled response is delivered to the client. Completion is counted at the client, not at enqueue-to-kernel.' },
  { group: 'Traffic & work', key: 'backgroundPerSec', label: 'Global background jobs /s', min: 0, max: 400, step: 20, help: 'Each job takes a 2 ms poll on the global runtime, competing with TCP accepts.' },
  { group: 'Heavy work', key: 'heavyTarget', label: 'Heavy task owner', choices: [{ value: 'local', label: 'Local runtime 1' }, { value: 'global', label: 'Global runtime' }], help: 'The task belongs to this runtime throughout its lifetime. With global connection execution, both choices use global.' },
  { group: 'Heavy work', key: 'heavyMode', label: 'How heavy work runs', choices: [{ value: 'cooperative', label: 'Explicit CPU chunks + yield' }, { value: 'inline', label: 'Synchronous / long poll' }, { value: 'offload', label: 'global_handle.spawn_blocking' }], help: 'Yielding is explicitly added by application code here. Tokio cannot preempt arbitrary synchronous CPU work. Offload uses the global runtime’s separate blocking pool.' },
  { group: 'Heavy work', key: 'heavyMs', label: 'Heavy work duration', min: 20, max: 1000, step: 20, unit: 'ms', help: 'Occupies one thread for this much total work, either in one poll, in explicit chunks, or in the blocking pool.' },
  { group: 'Heavy work', key: 'heavyEveryMs', label: 'Heavy job interval', min: 0, max: 2000, step: 100, unit: 'ms', help: 'Zero disables recurring heavy jobs. INJECT WORK still adds one job. Arrivals use an external clock so overload remains visible.' },
  { group: 'Heavy work', key: 'yieldMs', label: 'Explicit CPU chunk', min: 1, max: 40, step: 1, unit: 'ms', help: 'Application-chosen chunk size in cooperative mode. This is not Tokio’s internal cooperative budget or an automatic time slice.' },
  { group: 'Heavy work', key: 'blockingThreads', label: 'Blocking pool threads', min: 1, max: 8, step: 1, help: 'Modeled maximum for the global blocking pool. Extra jobs queue. Actual Tokio creates blocking threads on demand up to its configured limit.' },
  { group: 'Admission limits', key: 'backlogLimit', label: 'TCP backlog slots', min: 1, max: 128, step: 1, help: 'Completed connections wait for the accept task here. Overflow counts as a kernel drop; TCP retries and SYN queues are not modeled.' },
  { group: 'Admission limits', key: 'channelLimit', label: 'Channel slots / runtime', min: 1, max: 64, step: 1, help: 'Bounded application handoff. This example uses try_send and closes a connection when full. Using send().await would instead backpressure the accept task.' },
  { group: 'Admission limits', key: 'activeLimit', label: 'Active requests / runtime', min: 1, max: 256, step: 1, help: 'Application admission cap, not a Tokio task limit. The receiver stops draining its channel at this cap, keeping overload and simulation memory bounded.' },
  { group: 'Memory assumptions', key: 'requestBufferKiB', label: 'Request buffer', min: 1, max: 1024, step: 1, unit: ' KiB', help: 'Allocated on the destination when its request task is spawned; retained across Pending. The socket handoff moves a small descriptor, not a copy of this buffer.' },
  { group: 'Memory assumptions', key: 'responseBufferKiB', label: 'Response buffer', min: 1, max: 1024, step: 1, unit: ' KiB', help: 'Allocated when the response poll starts; retained until the final write finishes. Request and response buffers overlap in this model.' },
  { group: 'Memory assumptions', key: 'taskStateKiB', label: 'State per task', min: 1, max: 64, step: 1, unit: ' KiB', help: 'Assumed heap footprint of a future plus scheduler metadata, excluding separately counted buffers. This is workload dependent, not a Tokio constant. Pending tasks still occupy it.' },
  { group: 'Memory assumptions', key: 'coreStateKiB', label: 'App state per core', min: 0, max: 4096, step: 32, unit: ' KiB', help: 'Independently owned app state duplicated per per-core runtime. It lives in the shared process address space; adding cores multiplies this allocation.' },
  { group: 'Memory assumptions', key: 'cacheBudgetKiB', label: 'Effective cache budget', min: 64, max: 8192, step: 64, unit: ' KiB', help: 'Compare retained per-core data with an illustrative effective cache budget. This is not measured cache occupancy or a hard RAM limit, and adds no synthetic latency. NUMA and exact cache behavior are not simulated.' },
];

/** Treat shared links as untrusted configuration, including enum values. */
export function normalizeTokioConfig(input: TokioConfig): TokioConfig {
  const cfg = structuredClone(input);
  const defaults = baseTokioConfig();
  for (const s of TOKIO_SETTINGS) {
    if ('choices' in s) {
      if (!s.choices.some(c => c.value === cfg[s.key])) Object.assign(cfg, { [s.key]: defaults[s.key] });
    } else {
      const value = Number.isFinite(cfg[s.key]) ? cfg[s.key] : defaults[s.key];
      cfg[s.key] = Math.max(s.min, Math.min(s.max, s.step < 1 ? Math.round(value * 10) / 10 : Math.round(value)));
    }
  }
  return cfg;
}

export function describeTokioOptions(): OptionDoc[] {
  const cfg = baseTokioConfig();
  return TOKIO_SETTINGS.map(s => ({
    group: s.group, label: s.label, path: s.key,
    kind: 'choices' in s ? 'choice' : 'range',
    ...('choices' in s ? { choices: s.choices.map(c => `${c.value} — ${c.label}`) } : { range: { min: s.min, max: s.max, step: s.step } }),
    value: String(cfg[s.key]), info: { what: s.help, how: 'Changes start a fresh run; comparison panes are configured independently.', expect: 'Watch queue depth, worker occupancy, and readiness-to-poll delay.' },
  }));
}
