import { computeYMax, drawChart, type StripChartDef } from '../render/stripChart';
import type { Bucket, Runtime, TokioSimulation } from './engine/simulation';
import { memorySize, renderMemory, RequestInspector } from './inspector';

const COLORS = { accept: '#56b4e9', receive: '#56b4e9', request: '#00c49a', background: '#cc79a7', heavy: '#e69f00', blocking: '#e69f00' };
const CHARTS: StripChartDef<Bucket, TokioSimulation>[] = [
  { title: 'COMPLETED /s', series: [{ label: 'responses', color: COLORS.request, value: b => b.completed }], threshold: s => ({ value: s.cfg.connectionsPerSec, label: 'offered' }) },
  { title: 'QUEUED', series: [{ label: 'TCP', color: COLORS.accept, value: b => b.backlog }, { label: 'app + ready', color: COLORS.heavy, value: b => b.queued }] },
  { title: 'RESPONSE ms', series: [{ label: 'p95 / 100 ms bucket', color: COLORS.request, value: b => b.latency }] },
  { title: 'OS READY → POLL ms', series: [{ label: 'max / 100 ms bucket', color: COLORS.heavy, value: b => b.wakeDelay }] },
  { title: 'APP HEAP KiB', series: [{ label: 'owned allocations', color: COLORS.background, value: b => b.heapKiB }] },
];

export function tokioChartScales(sims: TokioSimulation[]): number[] {
  return CHARTS.map(def => Math.max(...sims.map(sim => Math.max(
    computeYMax(def, sim.buckets, Math.max(0, sim.now - 10000), sim),
    (def.threshold?.(sim)?.value ?? 0) * 1.1,
  ))));
}

export class TokioRenderer {
  private stats: HTMLElement;
  private flow: HTMLElement;
  private global: HTMLElement;
  private locals: HTMLElement[];
  private pool: HTMLElement;
  private trace: HTMLElement;
  private timeline: HTMLCanvasElement;
  private charts: HTMLCanvasElement[];
  private lastDraw = -Infinity;
  private inspector: RequestInspector;
  private memory: HTMLElement;

  constructor(root: HTMLElement, sim: TokioSimulation, hooks: { follow(): void; next(): void }) {
    root.innerHTML = `
      <div class="tokio-request-host"></div>
      <div class="tokio-timeline"><div class="tokio-section-title">THREAD ACTIVITY <span>last 1.2 s · white = followed request · blank = available</span></div><canvas aria-label="Thread activity with the followed request highlighted" role="img"></canvas></div>
      <div class="tokio-legend"><span class="tk-accept">● accept / receive</span><span class="tk-request">● request poll</span><span class="tk-background">● background</span><span class="tk-heavy">● heavy / offload</span><span class="tk-long">● long poll</span></div>
      <div class="tokio-stats"></div>
      <div class="tokio-flow"></div>
      <div class="tokio-drops"></div>
      <div class="tokio-runtime tokio-global"></div>
      <div class="tokio-handoff">↓ bounded mpsc · explicit application dispatch ↓</div>
      <div class="tokio-locals"></div>
      <div class="tokio-pool"></div>
      <div class="tokio-memory"></div>
      <div class="tokio-charts"></div>
      <details class="tokio-events" open><summary>Task events <span>simulation time</span></summary><ol></ol></details>`;
    this.stats = root.querySelector('.tokio-stats')!;
    this.inspector = new RequestInspector(root.querySelector('.tokio-request-host')!, sim, hooks);
    this.memory = root.querySelector('.tokio-memory')!;
    this.flow = root.querySelector('.tokio-flow')!;
    this.global = root.querySelector('.tokio-global')!;
    this.pool = root.querySelector('.tokio-pool')!;
    this.trace = root.querySelector('.tokio-events ol')!;
    this.timeline = root.querySelector('.tokio-timeline canvas')!;
    this.locals = sim.runtimes.slice(1).map(() => {
      const node = document.createElement('div'); node.className = 'tokio-runtime';
      root.querySelector('.tokio-locals')!.append(node); return node;
    });
    if (!this.locals.length) root.querySelector('.tokio-handoff')!.textContent = 'Connection tasks share the global scheduler; no per-thread runtimes in this layout.';
    this.charts = CHARTS.map(def => {
      const canvas = document.createElement('canvas'); canvas.setAttribute('aria-label', def.title); canvas.setAttribute('role', 'img');
      root.querySelector('.tokio-charts')!.append(canvas); return canvas;
    });
  }

  draw(sim: TokioSimulation, force = false, scales?: number[]): void {
    if (!force && sim.now === this.lastDraw) return;
    this.lastDraw = sim.now;
    this.inspector.draw(sim);
    const memoryOpen = this.memory.querySelector('details')?.open ?? false;
    this.memory.innerHTML = renderMemory(sim);
    this.memory.querySelector('details')!.open = memoryOpen;
    const b = sim.buckets.at(-1);
    this.stats.innerHTML = [
      ['COMPLETED', sim.completed, 'tk-request'], ['IN FLIGHT', sim.inFlight, ''],
      ['DROPPED / CLOSED', sim.kernelDrops + sim.handoffDrops, sim.kernelDrops + sim.handoffDrops ? 'tk-long' : ''],
      ['OS READINESS DELAY · MAX', `${sim.maxWakeDelay.toFixed(1)} ms`, sim.maxWakeDelay > 20 ? 'tk-heavy' : ''],
    ].map(([label, value, cls]) => `<div><b class="${cls}">${value}</b><span>${label}</span></div>`).join('');
    this.flow.innerHTML = `<span><b>${sim.cfg.connectionsPerSec}/s</b> TCP arrivals</span><span>→</span><span><b>${sim.backlog.length} / ${sim.cfg.backlogLimit}</b> kernel backlog</span><span>→</span><span><b>${sim.accepted}</b> accepted</span>`;
    this.runtime(this.global, sim.runtimes[0], sim, true);
    this.locals.forEach((node, i) => this.runtime(node, sim.runtimes[i + 1], sim, false));
    this.flow.nextElementSibling!.textContent = `${sim.kernelDrops} kernel drops · ${sim.handoffDrops} full-channel closes · ${sim.skippedJobs} background/heavy jobs rejected at the application cap`;
    this.pool.innerHTML = `<div><b>GLOBAL BLOCKING POOL</b><span>Explicit global_handle.spawn_blocking · separate threads</span></div><strong>${sim.blocking.filter(w => w.task).length} / ${sim.blocking.length} busy · ${sim.blockingQueue.length} queued</strong><p>JoinHandle completion wakes the task on its original runtime. ${sim.heavyCompleted} heavy jobs completed · ${sim.backgroundCompleted} background jobs completed.</p>`;
    this.trace.innerHTML = sim.trace.slice(-5).reverse().map(e => `<li><time>${(e.time / 1000).toFixed(3)}s</time><span>${e.text}</span></li>`).join('') || '<li>Start to follow accept → dispatch → poll → Pending → wake → poll.</li>';
    this.flow.title = `${sim.kernelDrops} kernel drops; ${sim.handoffDrops} connections closed at a full channel; ${sim.skippedJobs} background/heavy jobs rejected by the application cap. Latest completion: ${sim.lastLatency.toFixed(1)} ms. Latest bucket p95: ${b?.latency.toFixed(1) ?? 0} ms.`;
    this.drawTimeline(sim);
    this.charts.forEach((canvas, i) => {
      const { g, w, h } = this.context(canvas);
      if (w > 0) drawChart(g, w, h, CHARTS[i], sim.buckets, Math.max(0, sim.now - 10000), 10000, sim, scales?.[i]);
    });
  }

  private runtime(node: HTMLElement, r: Runtime, sim: TokioSimulation, global: boolean): void {
    const io = [...r.tasks.values()].filter(t => t.state === 'io').length;
    const joins = [...r.tasks.values()].filter(t => t.state === 'blocking').length;
    const driver = r.ioReady.length;
    const blocked = r.workers.some(w => w.task?.kind === 'heavy' && sim.cfg.heavyMode === 'inline');
    node.classList.toggle('tokio-blocked', blocked);
    const selectedId = sim.tracked?.id;
    const ownsProbe = [...r.tasks.values()].some(t => t.connection?.id === selectedId && selectedId !== undefined) || r.channel.some(c => c.id === selectedId);
    node.classList.toggle('tokio-followed', ownsProbe);
    const ownMemory = sim.memory().runtimes[sim.runtimes.indexOf(r)];
    node.innerHTML = `<div class="tokio-runtime-title"><b>${global ? 'ACCEPT / GLOBAL' : r.name}${ownsProbe ? ' ◉' : ''}</b><span>${global ? `distinct runtime · ${r.workers.length} workers` : '1 core · 1 thread · 1 runtime'}</span></div>
      <div class="tokio-workers">${r.workers.map((w, i) => `<div class="tokio-worker ${w.task?.connection?.id === selectedId && selectedId !== undefined ? 'tokio-followed' : ''} ${w.task ? (w.task.kind === 'heavy' && sim.cfg.heavyMode === 'inline' ? 'tk-long' : `tk-${w.task.kind}`) : ''}"><span>${global ? `worker ${i + 1}` : 'thread'}</span><b>${w.task?.label ?? 'available'}</b><small>${w.task ? `${Math.max(0, w.until - sim.now).toFixed(1)} ms left in poll` : 'can poll a ready task'}</small></div>`).join('')}</div>
      <div class="tokio-queue"><span>READY <b>${r.ready.length}</b></span><div>${r.ready.slice(0, 8).map(t => `<i class="tk-${t.kind} ${t.connection?.id === selectedId && selectedId !== undefined ? 'tokio-followed' : ''}" title="${t.label}"></i>`).join('')}${r.ready.length > 8 ? `<small>+${r.ready.length - 8}</small>` : ''}</div></div>
      <div class="tokio-counts"><span>Pending I/O <b>${io}</b></span><span>Driver ready <b>${driver}</b></span><span>Await join <b>${joins}</b></span><span>Channel <b>${r.channel.length}/${sim.cfg.channelLimit}</b></span><span>Active <b>${r.active}/${sim.cfg.activeLimit}</b></span><span>Owned heap <b>${memorySize(ownMemory.totalKiB)}</b></span><span>Responses <b>${r.completed}</b></span></div>
      <p>${blocked ? 'Long poll: this worker cannot run another future.' : global ? 'Workers share this runtime’s tasks. Accept is one serial task.' : 'Independent scheduler + I/O driver. No stealing across runtimes.'}</p>`;
  }

  private context(canvas: HTMLCanvasElement): { g: CanvasRenderingContext2D; w: number; h: number } {
    const { width: w, height: h } = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    }
    const g = canvas.getContext('2d')!; g.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { g, w, h };
  }

  private drawTimeline(sim: TokioSimulation): void {
    const lanes = sim.runtimes.flatMap((r, ri) => r.workers.map((_, wi) => ({ key: `${ri}:${wi}`, label: ri === 0 ? `global / ${wi + 1}` : `core ${ri}` })));
    if (sim.cfg.heavyMode === 'offload' || sim.blocking.some(w => w.task)) sim.blocking.forEach((_, i) => lanes.push({ key: `blocking:${i}`, label: `blocking / ${i + 1}` }));
    this.timeline.style.height = `${lanes.length * 19 + 18}px`;
    const { g, w, h } = this.context(this.timeline);
    g.clearRect(0, 0, w, h);
    const x0 = 102, plotW = w - x0 - 8, start = Math.max(0, sim.now - 1200);
    g.font = '10px ui-monospace, monospace';
    lanes.forEach((lane, i) => {
      const y = i * 19 + 4;
      g.fillStyle = '#9ca3af'; g.fillText(lane.label, 6, y + 11);
      g.fillStyle = '#1f2329'; g.fillRect(x0, y, plotW, 13);
      for (const span of sim.spans) {
        if (span.lane !== lane.key || span.end < start || span.start > sim.now) continue;
        const left = x0 + (Math.max(start, span.start) - start) / 1200 * plotW;
        const right = x0 + (Math.min(sim.now, span.end) - start) / 1200 * plotW;
        g.fillStyle = span.long ? '#ff6e40' : COLORS[span.kind];
        g.fillRect(left, y, Math.max(1, right - left), 13);
        if (span.requestId === sim.tracked?.id && sim.tracked) {
          g.fillStyle = '#fff'; g.fillRect(left, y + 3, Math.max(2, right - left), 7);
        }
      }
    });
    g.fillStyle = '#7b8087'; g.fillText(`${(start / 1000).toFixed(1)}s`, x0, h - 2);
    g.textAlign = 'right'; g.fillText(`${((start + 1200) / 1000).toFixed(1)}s`, w - 8, h - 2); g.textAlign = 'left';
  }
}
