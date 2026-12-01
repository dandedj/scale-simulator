export type Cost = 'queue' | 'cpu' | 'io' | 'coordination' | 'network' | 'done';
export const REQUEST_STAGES = {
  backlog: ['TCP backlog', 'queue', 0],
  acceptReady: ['Accept task ready', 'queue', 0],
  accept: ['Accept poll', 'cpu', 0],
  handoff: ['Cross-thread handoff', 'coordination', 1],
  channel: ['Destination channel', 'queue', 1],
  receive: ['Receive + spawn', 'cpu', 1],
  requestReady: ['Request runnable', 'queue', 2],
  request: ['Read / process poll', 'cpu', 2],
  io: ['Await socket I/O', 'io', 3],
  driver: ['Readiness awaits driver', 'queue', 3],
  wake: ['Cross-runtime wake', 'coordination', 3],
  resumeReady: ['Continuation runnable', 'queue', 3],
  response: ['Build response', 'cpu', 4],
  write: ['Await socket writable', 'io', 4],
  writeDriver: ['Writable awaits driver', 'queue', 4],
  writeWake: ['Cross-runtime write wake', 'coordination', 4],
  writeReady: ['Write continuation ready', 'queue', 4],
  flush: ['Finish write poll', 'cpu', 4],
  wire: ['Kernel / network delivery', 'network', 5],
  complete: ['Client received response', 'done', 5],
  dropped: ['Connection rejected', 'done', 5],
} as const satisfies Record<string, readonly [string, Cost, number]>;
export type RequestStage = keyof typeof REQUEST_STAGES;

export interface RequestEvent {
  time: number;
  stage: RequestStage;
  runtime: number | null;
  thread: string;
  detail: string;
  ahead: number;
  competing: number;
  blockers: string[];
  retainedKiB: number;
  processKiB: number;
}
export interface RequestJourney {
  id: number;
  arrived: number;
  finished: number | null;
  destination: number | null;
  driver: number | null;
  events: RequestEvent[];
  crossThreadMessages: number;
  controlBytes: number;
  outcome: 'active' | 'complete' | 'dropped';
}

export function requestSummary(journey: RequestJourney, now: number) {
  const elapsed = (journey.finished ?? now) - journey.arrived;
  const costs: Record<Cost, number> = { queue: 0, cpu: 0, io: 0, coordination: 0, network: 0, done: 0 };
  let memoryKiBms = 0;
  let peakKiB = 0;
  journey.events.forEach((event, i) => {
    const duration = Math.max(0, (journey.events[i + 1]?.time ?? journey.finished ?? now) - event.time);
    costs[REQUEST_STAGES[event.stage][1]] += duration;
    memoryKiBms += event.retainedKiB * duration;
    peakKiB = Math.max(peakKiB, event.retainedKiB);
  });
  return { elapsed, costs, memoryKiBms, peakKiB };
}
