import { REQUEST_STAGES, requestSummary, type Cost } from './engine/request';
import type { TokioSimulation } from './engine/simulation';

const ms = (value: number) => `${value.toFixed(1)} ms`;
export const memorySize = (kib: number) => kib >= 1024 ? `${(kib / 1024).toFixed(2)} MiB` : `${kib.toFixed(1)} KiB`;
const COST_LABELS: Record<Cost, string> = { queue: 'Queued', cpu: 'On CPU', io: 'I/O wait', coordination: 'Cross-thread', network: 'Delivery', done: 'Finished' };

/** Durable request history. Selecting a row inspects its captured state without rewinding the workload. */
export class RequestInspector {
  private root: HTMLElement;
  private selected: number | null = null;
  private requestId = -1;
  private lastVersion = '';
  private sim: TokioSimulation;

  constructor(root: HTMLElement, sim: TokioSimulation, hooks: { follow(): void; next(): void }) {
    this.root = root; this.sim = sim;
    root.className = 'tokio-inspector';
    root.innerHTML = `<div class="tokio-inspector-head"><div><span class="tokio-eyebrow">ONE REQUEST · REAL COMPETITION</span><h3>Follow the request</h3></div><div class="tokio-trace-actions"><button class="btn" data-action="follow">+ FOLLOW REQUEST</button><button class="btn" data-action="next">NEXT STAGE →</button></div></div><div class="tokio-journey"></div>`;
    root.querySelector('[data-action="follow"]')!.addEventListener('click', hooks.follow);
    root.querySelector('[data-action="next"]')!.addEventListener('click', hooks.next);
    root.addEventListener('click', event => {
      const target = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-event]') : null;
      if (!target) return;
      this.selected = target.dataset.event === 'live' ? null : Number(target.dataset.event);
      this.lastVersion = ''; this.draw(this.sim);
    });
  }

  draw(sim: TokioSimulation): void {
    this.sim = sim;
    const journey = sim.tracked;
    const host = this.root.querySelector<HTMLElement>('.tokio-journey')!;
    if (!journey) {
      if (host.dataset.empty !== 'true') {
        host.innerHTML = `<p class="tokio-trace-empty">Press START to build background load. An ordinary request is traced at <b>1.0 s</b>, with no priority boost. Or use FOLLOW REQUEST to inject one now.</p><div class="tokio-milestones">${['TCP accept', 'Cross-thread handoff', 'Core task', 'I/O + wake', 'Response write', 'Client receives'].map((s, i) => `<span>${i + 1} · ${s}</span>`).join('')}</div>`;
        host.dataset.empty = 'true';
      }
      return;
    }
    host.dataset.empty = 'false';
    if (journey.id !== this.requestId) { this.requestId = journey.id; this.selected = null; }
    const version = `${journey.id}:${journey.events.length}:${journey.finished ?? Math.floor(sim.now / 20)}:${this.selected}`;
    if (version === this.lastVersion) return;
    this.lastVersion = version;
    const index = this.selected ?? journey.events.length - 1;
    const event = journey.events[index];
    const live = journey.events.at(-1)!;
    const summary = requestSummary(journey, sim.now);
    const duration = (journey.events[index + 1]?.time ?? journey.finished ?? sim.now) - event.time;
    const costs = Object.entries(summary.costs).filter(([key]) => key !== 'done') as Array<[Cost, number]>;
    const owner = event.runtime === null ? null : sim.runtimes[event.runtime];
    const blockers = this.selected === null && owner ? owner.workers.flatMap(w => w.task && w.task.connection?.id !== journey.id ? [w.task.label] : []) : event.blockers;
    const retained = this.selected === null && journey.finished !== null ? 0 : event.retainedKiB;
    const destination = journey.destination === null ? 'awaiting dispatch' : journey.destination === 0 ? 'global (alternative)' : `core ${journey.destination}`;
    const driver = journey.driver === null ? 'not registered yet' : journey.driver === 0 ? 'accept runtime' : `core ${journey.driver}`;
    const historyOpen = host.querySelector<HTMLDetailsElement>('.tokio-request-history')?.open ?? false;
    const historyScroll = host.querySelector('.tokio-trace-table')?.scrollTop ?? 0;
    const milestones = ['TCP accept', 'Cross-thread handoff', 'Core task', 'I/O + wake', 'Response write', journey.outcome === 'dropped' ? 'Rejected' : 'Client receives'];
    host.innerHTML = `
      <div class="tokio-request-status"><strong>REQUEST #${journey.id}</strong><b>${REQUEST_STAGES[live.stage][0]}</b><span>${ms(summary.elapsed)} ${journey.finished === null ? 'elapsed' : 'end to end'}</span></div>
      <div class="tokio-milestones">${milestones.map((s, i) => `<span class="${REQUEST_STAGES[live.stage][2] === i ? 'current' : journey.events.some(e => REQUEST_STAGES[e.stage][2] === i) ? 'visited' : ''}">${i + 1} · ${s}</span>`).join('')}</div>
      <div class="tokio-request-route"><span>Task owner: <b>${destination}</b></span><span>I/O driver: <b>${driver}</b></span><span><b>${journey.crossThreadMessages}</b> cross-thread messages · <b>${journey.controlBytes} B</b> modeled control payload</span></div>
      <div class="tokio-costs">${costs.map(([key, value]) => `<span class="cost-${key}"><b>${ms(value)}</b>${COST_LABELS[key]}</span>`).join('')}</div>
      <div class="tokio-waterfall" aria-label="Request latency breakdown">${costs.filter(([, value]) => value > 0).map(([key, value]) => `<span class="cost-${key}" style="flex-grow:${value}" title="${COST_LABELS[key]}: ${ms(value)}"></span>`).join('')}</div>
      <div class="tokio-inspect-detail"><div><b>${this.selected === null ? 'CURRENT / FINAL' : `EVENT ${index + 1}`} · ${REQUEST_STAGES[event.stage][0]}</b><button class="tokio-live" data-event="live">${this.selected === null ? 'Following latest' : 'Back to latest'}</button></div><p>${event.detail}</p><p><b>${event.thread}</b> · ${ms(duration)} in this stage · ${event.ahead} ahead at entry · ${event.competing} other tasks at entry</p><p>${blockers.length ? `Threads occupied by: <b>${blockers.join(', ')}</b>` : 'No competing poll captured on this runtime.'}</p><p>Request retains <b>${memorySize(retained)}</b> here · peak <b>${memorySize(summary.peakKiB)}</b> · memory × lifetime <b>${summary.memoryKiBms.toFixed(0)} KiB·ms</b><br>Whole-process modeled app heap at stage entry: <b>${memorySize(event.processKiB)}</b></p></div>
      <details class="tokio-request-history" ${historyOpen ? 'open' : ''}><summary>End-to-end trace · ${journey.events.length} events · select a row to inspect</summary><div class="tokio-trace-table"><table><thead><tr><th>From arrival</th><th>Stage / execution location</th><th>Duration</th><th>Retained</th></tr></thead><tbody>${journey.events.map((e, i) => `<tr class="${i === index ? 'selected' : ''}"><td>+${ms(e.time - journey.arrived)}</td><td><button data-event="${i}" aria-pressed="${i === index}">${REQUEST_STAGES[e.stage][0]}</button><small>${e.thread}</small></td><td>${ms((journey.events[i + 1]?.time ?? journey.finished ?? sim.now) - e.time)}</td><td>${memorySize(e.retainedKiB)}</td></tr>`).join('')}</tbody></table></div></details>`;
    host.querySelector('.tokio-trace-table')!.scrollTop = historyScroll;
  }
}

export function renderMemory(sim: TokioSimulation): string {
  const memory = sim.memory();
  return `<div class="tokio-section-title">MEMORY & CORE LOCALITY <span>illustrative accounting · KiB</span></div>
    <div class="tokio-memory-totals"><span>App heap <b>${memorySize(memory.heapKiB)}</b></span><span>Kernel sockets <b>${memorySize(memory.kernelKiB)}</b></span><span>Stack virtual budget at thread cap <b>${memorySize(memory.stackReserveKiB)}</b></span></div>
    <div class="tokio-memory-cores">${memory.runtimes.map((m, i) => {
      const ratio = m.workingSetKiB / sim.cfg.cacheBudgetKiB;
      return `<div><b>${i ? `CORE ${i} · own runtime` : 'ACCEPT / GLOBAL'}</b><strong>${memorySize(m.totalKiB)} owned</strong><p>Fixed ${memorySize(m.fixedKiB)} · tasks ${memorySize(m.tasksKiB)}<br>Buffers ${memorySize(m.buffersKiB)} · contexts + channel ${memorySize(m.connectionsKiB + m.channelKiB)}</p>${i ? `<div class="tokio-memory-meter"><i style="width:${Math.min(100, ratio * 100)}%" class="${ratio > 1 ? 'over' : ''}"></i></div><small>${memorySize(m.workingSetKiB)} retained data / ${memorySize(sim.cfg.cacheBudgetKiB)} assumed cache budget${ratio > 1 ? ' · potential cache pressure' : ''}</small>` : '<small>Socket descriptors are published through shared channel memory; request buffers are allocated on the destination.</small>'}</div>`;
    }).join('')}</div>
    <p class="tokio-memory-note"><b>Shared RAM, separate ownership.</b> Per-core runtimes own allocations in one process address space. Core caches hold copies of data; moving a socket does not copy the request buffer or move physical pages. Channel publication and remote wakes require cross-core synchronization. Pending tasks keep their buffers. Cache bars compare retained data with a budget; they do not measure misses or add latency.</p>
    <details><summary>Accounting assumptions</summary><p class="tokio-memory-note">256 KiB bookkeeping per runtime; 1 KiB per accepted socket context; 64 B per occupied channel slot or modeled notification; 16 KiB kernel allowance per live connection; 512 KiB virtual stack budget per async thread and maximum blocking thread. Task state and buffers are configurable. Stack reservation is separate from heap and is not resident RAM. Allocator retention, actual Tokio allocation sizes, NUMA placement, physical-core contention and hardware cache behavior are not modeled. Core affinity is assumed, not supplied by Tokio.</p></details>`;
}
