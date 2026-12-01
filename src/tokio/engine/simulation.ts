import { EventQueue } from '../../engine/eventQueue';
import { normalizeTokioConfig, type TokioConfig } from './config';
import type { RequestEvent, RequestJourney, RequestStage } from './request';

type Kind = 'accept' | 'receive' | 'request' | 'background' | 'heavy';
type State = 'ready' | 'running' | 'io' | 'driver' | 'waking' | 'blocking' | 'done';
interface Connection {
  id: number; arrived: number; stage: RequestStage; owner: number; destination: number;
  driver: number; availableAt: number; published: boolean; context: boolean; requestBuffer: boolean;
  responseBuffer: boolean; journey?: RequestJourney;
}
export interface Task {
  id: number; label: string; kind: Kind; state: State; runtime: number;
  remaining: number; phase: number; queuedAt: number; wakeAt: number | null;
  connection?: Connection;
  worker?: number;
}
export interface Worker { task: Task | null; until: number }
export interface Runtime {
  name: string; workers: Worker[]; ready: Task[]; tasks: Map<number, Task>;
  channel: Connection[]; active: number; completed: number; receiver: Task | null;
  lastWorker: number; polls: number; maxWakeDelay: number;
  ioReady: Task[];
}
export interface Span { lane: string; start: number; end: number; label: string; kind: Kind | 'blocking'; long: boolean; requestId?: number }
export interface Trace { time: number; text: string; kind: Kind | 'blocking' }
export interface Bucket { time: number; completed: number; backlog: number; queued: number; latency: number; wakeDelay: number; heapKiB: number }
export interface RuntimeMemory { fixedKiB: number; tasksKiB: number; buffersKiB: number; connectionsKiB: number; channelKiB: number; totalKiB: number; workingSetKiB: number }
export interface MemorySnapshot { runtimes: RuntimeMemory[]; heapKiB: number; kernelKiB: number; stackReserveKiB: number }

/**
 * Teaching model, not Tokio's scheduler implementation: one FIFO ready queue
 * per runtime abstracts local queues / injection / stealing / LIFO behavior.
 * Each worker executes an entire poll. Only an explicit yield or Pending frees
 * it. No task crosses runtimes after spawn. A driver services external readiness
 * only when at least one of its runtime's workers is between polls. This omits
 * Tokio's exact event-check intervals but captures starvation by long polls.
 */
export class TokioSimulation {
  readonly cfg: TokioConfig;
  now = 0;
  readonly runtimes: Runtime[];
  readonly backlog: Connection[] = [];
  readonly blockingQueue: Task[] = [];
  readonly blocking: Worker[];
  readonly spans: Span[] = [];
  readonly trace: Trace[] = [];
  readonly buckets: Bucket[] = [];
  tracked: RequestJourney | null = null;
  readonly connections = new Map<number, Connection>();
  crossThreadMessages = 0;
  offered = 0;
  accepted = 0;
  completed = 0;
  kernelDrops = 0;
  handoffDrops = 0;
  heavyCompleted = 0;
  backgroundCompleted = 0;
  skippedJobs = 0;
  lastLatency = 0;
  private maxCompletedWakeDelay = 0;
  private events = new EventQueue();
  private acceptTask: Task | null = null;
  private nextTask = 0;
  private dispatchIndex = 0;
  private previousCompleted = 0;
  private latencies: number[] = [];
  private windowWakeDelay = 0;

  constructor(config: TokioConfig) {
    this.cfg = normalizeTokioConfig(config);
    this.runtimes = [this.runtime('GLOBAL', this.cfg.globalThreads)];
    if (this.cfg.topology === 'hybrid') for (let i = 0; i < this.cfg.localThreads; i++) this.runtimes.push(this.runtime(`CORE ${i + 1}`, 1));
    this.blocking = Array.from({ length: this.cfg.blockingThreads }, () => ({ task: null, until: 0 }));
    if (this.cfg.connectionsPerSec > 0) this.repeat(1000 / this.cfg.connectionsPerSec, () => this.arrive());
    if (this.cfg.backgroundPerSec > 0) this.repeat(1000 / this.cfg.backgroundPerSec, () => this.addJob('background', 0, 2));
    if (this.cfg.heavyEveryMs > 0) this.repeat(this.cfg.heavyEveryMs, () => this.injectHeavy());
    this.repeat(100, () => this.sample());
    // Warm up ordinary traffic first. The probe gets no priority or reserved slot.
    this.events.schedule(1000, () => { if (!this.tracked) this.injectRequest(); });
  }

  step(dt: number): void {
    if (!Number.isFinite(dt) || dt < 0) return;
    const target = this.now + dt;
    let event;
    while ((event = this.events.popDue(target))) {
      this.now = event.time;
      event.fire();
      this.pump();
    }
    this.now = target;
  }

  injectHeavy(): void {
    const owner = this.cfg.heavyTarget === 'local' && this.runtimes.length > 1 ? 1 : 0;
    this.addJob('heavy', owner, this.cfg.heavyMs);
    this.pump();
  }

  injectRequest(): RequestJourney {
    this.arrive(true); this.pump();
    return this.tracked!;
  }

  nextEventTime(): number { return this.events.peekTime(); }

  get inFlight(): number {
    return this.connections.size;
  }

  /** Include futures still waiting, so a stalled runtime cannot look healthy. */
  get maxWakeDelay(): number {
    return Math.max(this.maxCompletedWakeDelay, this.pendingWakeDelay());
  }

  private pendingWakeDelay(): number {
    let delay = 0;
    for (const r of this.runtimes) for (const t of r.tasks.values()) {
      if (t.wakeAt !== null && t.state !== 'running') delay = Math.max(delay, this.now - t.wakeAt);
    }
    return delay;
  }

  private runtime(name: string, workers: number): Runtime {
    return { name, workers: Array.from({ length: workers }, () => ({ task: null, until: 0 })), ready: [], tasks: new Map(), channel: [], active: 0, completed: 0, receiver: null, lastWorker: -1, polls: 0, maxWakeDelay: 0, ioReady: [] };
  }

  private repeat(interval: number, action: () => void): void {
    const fire = () => { action(); this.events.schedule(this.now + interval, fire); };
    this.events.schedule(this.now + interval, fire);
  }

  private task(kind: Kind, runtime: number, duration: number, connection?: Connection): Task {
    const id = ++this.nextTask;
    const task: Task = { id, label: connection ? `${kind} #${connection.id}` : `${kind} ${id}`, kind, runtime, remaining: duration, state: 'ready', phase: 0, queuedAt: this.now, wakeAt: null, connection };
    this.runtimes[runtime].tasks.set(id, task);
    this.enqueue(task);
    return task;
  }

  private enqueue(task: Task, woke = false): void {
    task.state = 'ready'; task.queuedAt = this.now;
    if (woke && task.wakeAt === null) task.wakeAt = this.now;
    this.runtimes[task.runtime].ready.push(task);
  }

  private arrive(follow = false): void {
    const c: Connection = { id: ++this.offered, arrived: this.now, stage: 'backlog', owner: 0, destination: 0, driver: 0, availableAt: this.now, published: false, context: false, requestBuffer: false, responseBuffer: false };
    if (follow) {
      // Keep only the selected history, even if a previous probe is still active.
      for (const old of this.connections.values()) old.journey = undefined;
      c.journey = { id: c.id, arrived: this.now, finished: null, destination: null, driver: null, events: [], crossThreadMessages: 0, controlBytes: 0, outcome: 'active' };
      this.tracked = c.journey;
    }
    this.connections.set(c.id, c);
    this.move(c, 'backlog', null, 'TCP handshake complete. Wait for the accept task; other arrivals continue.');
    if (this.backlog.length >= this.cfg.backlogLimit) { this.kernelDrops++; this.reject(c, 'Kernel backlog full. No application request task was created.'); return; }
    this.backlog.push(c);
  }

  private addJob(kind: 'background' | 'heavy', owner: number, duration: number): void {
    // Explicit application admission, also bounds memory during extreme overload.
    const count = [...this.runtimes[owner].tasks.values()].filter(t => t.kind === kind).length;
    if (count >= this.cfg.activeLimit) { this.skippedJobs++; return; }
    const t = this.task(kind, owner, duration);
    if (kind === 'heavy') this.log(t, `${this.runtimes[owner].name}: heavy work submitted (${this.cfg.heavyMode})`);
  }

  private pump(): void {
    if (!this.acceptTask && this.backlog.length) {
      const c = this.backlog.shift()!;
      this.acceptTask = this.task('accept', 0, 1, c);
      this.move(c, 'acceptReady', 0, 'Accept is runnable, but must compete with other tasks on the accept runtime.');
    }
    this.serviceDrivers();
    for (let ri = 0; ri < this.runtimes.length; ri++) {
      const r = this.runtimes[ri];
      if (!r.receiver && r.channel.length && r.channel[0].published && r.active < this.cfg.activeLimit) r.receiver = this.task('receive', ri, 0.5, r.channel[0]);
      // Rotation illustrates legal migration between polls in a shared runtime.
      for (let n = 0, start = r.lastWorker + 1; n < r.workers.length; n++) {
        const wi = (start + n) % r.workers.length;
        const worker = r.workers[wi];
        if (worker.task || !r.ready.length) continue;
        const t = r.ready.shift()!;
        r.lastWorker = wi; r.polls++;
        t.state = 'running'; t.worker = wi; worker.task = t;
        const c = t.connection;
        if (c) {
          if (t.kind === 'accept') c.context = true;
          if (t.kind === 'request' && t.phase === 1) c.responseBuffer = true;
          const stage = t.kind === 'accept' ? 'accept' : t.kind === 'receive' ? 'receive' : t.phase === 0 ? 'request' : t.phase === 1 ? 'response' : 'flush';
          this.move(c, stage, ri, t.kind === 'receive' ? 'Receive socket ownership, then spawn a NEW task on this runtime. The accept task stays on global.' : t.kind === 'request' && t.phase === 1 ? 'Resume on the same owning runtime; allocate response buffer while request data is still retained.' : 'This future is being polled. Only this thread executes it; other runnable tasks must wait for a free worker.', wi);
        }
        if (t.wakeAt !== null) {
          const delay = this.now - t.wakeAt;
          r.maxWakeDelay = Math.max(r.maxWakeDelay, delay);
          this.maxCompletedWakeDelay = Math.max(this.maxCompletedWakeDelay, delay);
          this.windowWakeDelay = Math.max(this.windowWakeDelay, delay);
          t.wakeAt = null;
        }
        const offload = t.kind === 'heavy' && this.cfg.heavyMode === 'offload' && t.phase === 0;
        const duration = offload ? 0.5 : t.kind === 'heavy' && this.cfg.heavyMode === 'cooperative' ? Math.min(t.remaining, this.cfg.yieldMs) : t.remaining;
        worker.until = this.now + duration;
        this.spans.push({ lane: `${ri}:${wi}`, start: this.now, end: worker.until, label: t.label, kind: t.kind, long: t.kind === 'heavy' && this.cfg.heavyMode === 'inline', requestId: c?.id });
        this.events.schedule(worker.until, () => { worker.task = null; this.finishPoll(t, duration, offload); });
      }
    }
    this.pumpBlocking();
  }

  private finishPoll(t: Task, duration: number, offload: boolean): void {
    const r = this.runtimes[t.runtime];
    if (offload) {
      t.state = 'blocking'; t.phase = 1; this.blockingQueue.push(t);
      this.log(t, `${r.name}: spawn_blocking → await JoinHandle (Pending; thread free)`);
      return;
    }
    t.remaining -= duration;
    if (t.remaining > 1e-6) { this.enqueue(t); return; }
    if (t.kind === 'accept') {
      this.accepted++; this.acceptTask = null;
      this.finishTask(t);
      const index = this.dispatchIndex++;
      const local = this.cfg.routing === 'hot-first' && this.cfg.localThreads > 1
        ? (index % 10 < 8 ? 0 : 1 + (Math.floor(index / 10) * 2 + index % 10 - 8) % (this.cfg.localThreads - 1))
        : index % this.cfg.localThreads;
      const destination = this.runtimes.length > 1 ? local + 1 : 0;
      const target = this.runtimes[destination];
      const c = t.connection!;
      c.destination = destination; c.driver = this.cfg.socketDriver === 'accept' ? 0 : destination;
      if (c.journey) { c.journey.destination = destination; c.journey.driver = c.driver; }
      if (target.channel.length >= this.cfg.channelLimit) {
        this.handoffDrops++; this.log(t, `#${t.connection!.id}: ${target.name} channel full → close`);
        this.reject(c, `${target.name} channel full. try_send fails; application closes this connection without spawning a request.`);
      } else {
        c.owner = destination;
        c.availableAt = this.now + (destination === 0 ? 0 : this.cfg.handoffDelayMs);
        target.channel.push(c);
        if (destination !== 0) this.crossThread(c);
        this.move(c, 'handoff', 0, destination === 0 ? 'Publish the socket to the application channel on this runtime.' : `Publish socket descriptor to ${target.name} mpsc; synchronize shared queue metadata and notify its receiver. No request-buffer copy.`, t.worker);
        this.events.schedule(c.availableAt, () => { c.published = true; this.move(c, 'channel', destination, 'Socket is visible to the receiver. Channel order, scheduler contention, or the active-request cap may delay dequeue.'); });
        this.log(t, `#${t.connection!.id}: accept → try_send to ${target.name}`);
      }
    } else if (t.kind === 'receive') {
      r.receiver = null;
      const connection = r.channel.shift()!;
      this.finishTask(t);
      r.active++;
      connection.requestBuffer = true;
      this.task('request', t.runtime, this.cfg.requestCpuMs / 2, connection);
      this.move(connection, 'requestReady', t.runtime, `Request task and buffer allocated on ${r.name}. I/O driver: ${this.runtimes[connection.driver].name}. Runnable does not mean running.`);
    } else if (t.kind === 'request') {
      if (t.phase === 0) {
        t.phase = 1; t.state = 'io';
        this.log(t, `#${t.connection!.id}: ${r.name} polls I/O → Pending; thread free`);
        this.waitForIO(t, false);
        return;
      }
      if (t.phase === 1) {
        t.phase = 2; t.state = 'io'; this.waitForIO(t, true); return;
      }
      const c = t.connection!;
      r.active--; this.finishTask(t);
      c.context = false; c.requestBuffer = false; c.responseBuffer = false;
      this.move(c, 'wire', null, 'Write finished. Drop future, connection context, and app buffers. Kernel/network delivery still takes time.');
      this.events.schedule(this.now + this.cfg.networkMs, () => {
        r.completed++; this.completed++;
        this.lastLatency = this.now - c.arrived; this.latencies.push(this.lastLatency);
        this.connections.delete(c.id);
        if (c.journey) { c.journey.finished = this.now; c.journey.outcome = 'complete'; }
        this.move(c, 'complete', null, 'Client received the response. This trace stays pinned while other traffic continues.');
        this.log(t, `#${c.id}: client received response`);
      });
    } else if (t.kind === 'heavy') {
      this.heavyCompleted++;
      this.log(t, `${r.name}: heavy task complete`);
    } else this.backgroundCompleted++;
    this.finishTask(t);
  }

  private finishTask(t: Task): void { t.state = 'done'; this.runtimes[t.runtime].tasks.delete(t.id); }

  private waitForIO(t: Task, write: boolean): void {
    const c = t.connection!;
    this.move(c, write ? 'write' : 'io', t.runtime, write ? 'Write would block: return Pending. The task and both buffers stay allocated; the thread is free.' : 'Read is Pending. Store the waker; retain future and request buffer, but release the thread.', t.worker);
    this.events.schedule(this.now + (write ? this.cfg.writeWaitMs : this.cfg.ioMs), () => {
      t.state = 'driver'; t.wakeAt = this.now; this.runtimes[c.driver].ioReady.push(t);
      this.move(c, write ? 'writeDriver' : 'driver', c.driver, 'OS readiness is available. The registered runtime must reach its I/O driver between task polls.');
    });
  }

  private serviceDrivers(): void {
    for (const [ri, r] of this.runtimes.entries()) {
      if (!r.workers.some(w => !w.task)) continue;
      for (const t of r.ioReady.splice(0)) {
        const c = t.connection!;
        const write = t.phase === 2;
        const remote = ri !== t.runtime;
        const wake = () => {
          t.remaining = write ? 0.25 : this.cfg.requestCpuMs / 2;
          this.enqueue(t, true);
          this.move(c, write ? 'writeReady' : 'resumeReady', t.runtime, 'Waker enqueued the continuation on its original runtime. It still waits behind runnable work.');
          this.log(t, `#${c.id}: driver ${r.name} → wake → ${this.runtimes[t.runtime].name}`);
        };
        if (remote) {
          t.state = 'waking'; this.crossThread(c);
          this.move(c, write ? 'writeWake' : 'wake', ri, `Driver on ${r.name} wakes a task owned by ${this.runtimes[t.runtime].name}; synchronize its ready queue. The task does not migrate.`);
          this.events.schedule(this.now + this.cfg.handoffDelayMs, wake);
        } else wake();
      }
    }
  }

  private crossThread(c: Connection): void {
    this.crossThreadMessages++;
    if (c.journey) { c.journey.crossThreadMessages++; c.journey.controlBytes += 64; }
  }

  private reject(c: Connection, detail: string): void {
    c.context = false; this.connections.delete(c.id);
    if (c.journey) { c.journey.finished = this.now; c.journey.outcome = 'dropped'; }
    this.move(c, 'dropped', null, detail);
  }

  /** Logical ownership in shared RAM, not physical residency or RSS. */
  memory(): MemorySnapshot {
    const runtimes = this.runtimes.map((r, ri): RuntimeMemory => {
      const owned = [...this.connections.values()].filter(c => c.owner === ri);
      const tasksKiB = r.tasks.size * this.cfg.taskStateKiB;
      const buffersKiB = owned.reduce((n, c) => n + (c.requestBuffer ? this.cfg.requestBufferKiB : 0) + (c.responseBuffer ? this.cfg.responseBufferKiB : 0), 0);
      const connectionsKiB = owned.filter(c => c.context).length; // illustrative 1 KiB context
      const channelKiB = r.channel.length * 64 / 1024; // occupied descriptor slots only
      const appState = ri ? this.cfg.coreStateKiB : 0;
      const fixedKiB = 256 + appState; // illustrative runtime bookkeeping
      const workingSetKiB = appState + tasksKiB + buffersKiB + connectionsKiB + channelKiB;
      return { fixedKiB, tasksKiB, buffersKiB, connectionsKiB, channelKiB, workingSetKiB, totalKiB: fixedKiB + tasksKiB + buffersKiB + connectionsKiB + channelKiB };
    });
    return { runtimes, heapKiB: runtimes.reduce((n, r) => n + r.totalKiB, 0), kernelKiB: this.connections.size * 16,
      stackReserveKiB: (this.runtimes.reduce((n, r) => n + r.workers.length, 0) + this.blocking.length) * 512 };
  }

  private retainedKiB(c: Connection): number {
    const tasks = this.runtimes.reduce((n, r) => n + [...r.tasks.values()].filter(t => t.connection === c).length, 0);
    const queued = this.runtimes.some(r => r.channel.includes(c));
    return (c.context ? 1 : 0) + (c.requestBuffer ? this.cfg.requestBufferKiB : 0) + (c.responseBuffer ? this.cfg.responseBufferKiB : 0) + tasks * this.cfg.taskStateKiB + (queued ? 64 / 1024 : 0);
  }

  private move(c: Connection, stage: RequestStage, runtime: number | null, detail: string, worker?: number): void {
    c.stage = stage;
    if (!c.journey) return;
    const r = runtime === null ? null : this.runtimes[runtime];
    const ahead = stage === 'backlog' ? this.backlog.length : stage === 'channel' || stage === 'handoff' ? Math.max(0, this.runtimes[c.destination].channel.indexOf(c)) : r ? Math.max(0, r.ready.findIndex(t => t.connection === c)) : 0;
    const event: RequestEvent = { time: this.now, stage, runtime,
      thread: runtime === null ? 'kernel / client' : runtime === 0 ? `accept runtime${worker === undefined ? '' : ` / worker ${worker + 1}`}` : `core ${runtime} / single thread`,
      detail, ahead, competing: r ? [...r.tasks.values()].filter(t => t.connection !== c).length : Math.max(0, this.connections.size - 1),
      blockers: r ? r.workers.flatMap(w => w.task && w.task.connection !== c ? [w.task.label] : []) : [],
      retainedKiB: this.retainedKiB(c), processKiB: this.memory().heapKiB };
    c.journey.events.push(event);
  }

  private pumpBlocking(): void {
    this.blocking.forEach((worker, wi) => {
      if (worker.task || !this.blockingQueue.length) return;
      const t = this.blockingQueue.shift()!;
      worker.task = t; worker.until = this.now + t.remaining;
      this.spans.push({ lane: `blocking:${wi}`, start: this.now, end: worker.until, label: t.label, kind: 'blocking', long: false });
      this.events.schedule(worker.until, () => {
        worker.task = null;
        t.remaining = 0.5;
        this.enqueue(t, true);
        this.log(t, `Blocking work finished → wake JoinHandle on ${this.runtimes[t.runtime].name}`);
      });
    });
  }

  private log(t: Task, text: string): void {
    this.trace.push({ time: this.now, text, kind: t.kind });
    if (this.trace.length > 80) this.trace.shift();
  }

  private sample(): void {
    const sorted = this.latencies.sort((a, b) => a - b);
    this.buckets.push({ time: this.now, completed: (this.completed - this.previousCompleted) * 10,
      backlog: this.backlog.length, queued: this.runtimes.reduce((n, r) => n + r.channel.length + r.ready.length, 0),
      latency: sorted.length ? sorted[Math.ceil(sorted.length * 0.95) - 1] : 0, wakeDelay: Math.max(this.windowWakeDelay, this.pendingWakeDelay()), heapKiB: this.memory().heapKiB });
    this.previousCompleted = this.completed; this.latencies = []; this.windowWakeDelay = 0;
    if (this.buckets.length > 100) this.buckets.shift();
    // Long spans can finish after later, short spans: don't prune only the front.
    const keep = this.spans.filter(s => s.end >= this.now - 1200);
    this.spans.splice(0, this.spans.length, ...keep);
  }
}
