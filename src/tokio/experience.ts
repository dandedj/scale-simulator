import { applyOverrides, diff, type LinkState } from '../deeplink';
import type { Experience, ExperienceHosts, PlaybackController } from '../experience';
import { normalizeTokioConfig, TOKIO_PRESETS, TOKIO_SETTINGS, tokioPreset } from './engine/config';
import { TokioSimulation } from './engine/simulation';
import { tokioChartScales, TokioRenderer } from './render';

interface Pane { sim: TokioSimulation; renderer: TokioRenderer; scenario: string }

export class TokioExperience implements Experience {
  readonly maxSimStepMs = 100;
  private hosts!: ExperienceHosts;
  private playback!: PlaybackController;
  private panes: Pane[] = [];
  private selected = 0;
  private pause!: HTMLButtonElement;
  private compareButton!: HTMLButtonElement;
  private lastRender = -Infinity;
  private autoStoppedFor = '';
  private pauseAtEnd = true;

  mount(hosts: ExperienceHosts, playback: PlaybackController): void {
    this.hosts = hosts; this.playback = playback;
    playback.setTimeScale(0.2);
    playback.setStartHint('Start background traffic; a request joins at 1 s and stays highlighted end to end. FOLLOW REQUEST injects one now. NEXT STAGE advances it while all other tasks compete.');
    this.buildHeader();
    this.reset([{ config: TOKIO_PRESETS[0].config, scenario: TOKIO_PRESETS[0].id }]);
  }

  step(dt: number): void {
    this.panes.forEach(p => p.sim.step(dt));
    const signature = this.panes.map(p => p.sim.tracked?.id ?? '').join(':');
    if (this.pauseAtEnd && this.panes.every(p => p.sim.tracked && p.sim.tracked.outcome !== 'active') && signature !== this.autoStoppedFor) {
      this.autoStoppedFor = signature; this.playback.setPaused(true);
    }
  }
  simTimeMs(): number { return this.panes[0]?.sim.now ?? 0; }
  resize(): void {
    const scales = tokioChartScales(this.panes.map(p => p.sim));
    this.panes.forEach(p => p.renderer.draw(p.sim, true, scales));
  }
  render(): void {
    this.pause.textContent = this.playback.isPaused() ? '▶ PLAY' : 'Ⅱ PAUSE';
    if (this.simTimeMs() - this.lastRender < 8 && this.lastRender >= 0) return;
    const scales = tokioChartScales(this.panes.map(p => p.sim));
    this.panes.forEach(p => p.renderer.draw(p.sim, false, scales)); this.lastRender = this.simTimeMs();
  }
  unmount(): void {
    document.getElementById('app')?.classList.remove('compare');
    for (const host of [this.hosts.header, this.hosts.side, this.hosts.stage, this.hosts.hud]) host.replaceChildren();
  }

  deepLink(): LinkState {
    return { mode: 'tokio', scenario: this.panes[0].scenario, compare: this.panes.length > 1,
      scenarioB: this.panes[1]?.scenario,
      overrides: diff(tokioPreset(this.panes[0].scenario).config, this.panes[0].sim.cfg),
      overridesB: this.panes[1] ? diff(tokioPreset(this.panes[1].scenario).config, this.panes[1].sim.cfg) : {},
    };
  }
  applyDeepLink(params: URLSearchParams): void {
    const scenarios = [tokioPreset(params.get('s'))];
    if (params.get('cmp') === '1') scenarios.push(tokioPreset(params.get('s2') ?? 'offloaded'));
    this.reset(scenarios.map((p, i) => {
      const config = structuredClone(p.config); applyOverrides(config, params, i ? 'b.' : '');
      return { scenario: p.id, config: normalizeTokioConfig(config) };
    }));
  }

  private reset(configs = this.panes.map(p => ({ config: p.sim.cfg, scenario: p.scenario }))): void {
    const sideScroll = this.hosts.side.scrollTop;
    this.hosts.stage.replaceChildren(); this.lastRender = -Infinity; this.autoStoppedFor = '';
    document.getElementById('app')?.classList.toggle('compare', configs.length > 1);
    this.selected = Math.min(this.selected, configs.length - 1);
    this.panes = configs.map(({ config, scenario }, i) => {
      const section = document.createElement('section'); section.className = 'tokio-pane';
      const title = document.createElement('h2'); title.className = 'tokio-pane-title';
      const custom = Object.keys(diff(tokioPreset(scenario).config, normalizeTokioConfig(config))).length > 0;
      title.textContent = `${configs.length > 1 ? `${i ? 'B' : 'A'} · ` : ''}${tokioPreset(scenario).label}${custom ? ' · customized' : ''}`;
      const board = document.createElement('div'); board.className = 'tokio-board';
      section.append(title, board); this.hosts.stage.append(section);
      const sim = new TokioSimulation(config);
      return { scenario, sim, renderer: new TokioRenderer(board, sim, {
        follow: () => this.followRequest(), next: () => this.nextStage(i),
      }) };
    });
    this.compareButton.classList.toggle('active', configs.length > 1);
    this.buildSide(); this.hosts.side.scrollTop = sideScroll; this.playback.rearmGate(); this.resize();
  }

  private followRequest(): void {
    this.panes.forEach(p => p.sim.injectRequest());
    this.playback.setPaused(false); this.lastRender = -Infinity; this.resize();
  }

  private nextStage(pane: number): void {
    // Leave the start gate, then advance the SAME clock for all panes, including
    // unrelated tasks. No special priority or private clock for the probe.
    this.playback.setPaused(false); this.playback.setPaused(true);
    if (!this.panes[pane].sim.tracked || this.panes[pane].sim.tracked!.outcome !== 'active') this.panes.forEach(p => p.sim.injectRequest());
    const sim = this.panes[pane].sim;
    const count = sim.tracked!.events.length;
    const until = sim.now + 10000;
    while (sim.tracked!.outcome === 'active' && sim.tracked!.events.length === count && sim.now < until) {
      const next = Math.min(until, ...this.panes.map(p => p.sim.nextEventTime()));
      this.panes.forEach(p => p.sim.step(Math.max(0, next - p.sim.now)));
    }
    if (this.panes.every(p => p.sim.tracked?.outcome !== 'active')) this.autoStoppedFor = this.panes.map(p => p.sim.tracked?.id ?? '').join(':');
    this.lastRender = -Infinity; this.resize();
  }

  private button(text: string, action: () => void): HTMLButtonElement {
    const button = document.createElement('button'); button.className = 'btn'; button.textContent = text;
    button.addEventListener('click', action); return button;
  }

  private buildHeader(): void {
    const strip = document.createElement('div'); strip.className = 'time-controls';
    this.pause = this.button('▶ PLAY', () => this.playback.setPaused(!this.playback.isPaused()));
    const reset = this.button('↺ RESET', () => this.reset());
    const inject = this.button('+ INJECT WORK', () => {
      this.panes.forEach(p => p.sim.injectHeavy()); this.playback.setPaused(false);
    });
    inject.title = 'Add one heavy job to the selected owner in both panes';
    this.compareButton = this.button('⇄ COMPARE', () => {
      if (this.panes.length > 1) this.reset([{ config: this.panes[0].sim.cfg, scenario: this.panes[0].scenario }]);
      else this.reset([{ config: this.panes[0].sim.cfg, scenario: this.panes[0].scenario }, { config: tokioPreset('offloaded').config, scenario: 'offloaded' }]);
    });
    const speed = document.createElement('select'); speed.className = 'tokio-select'; speed.setAttribute('aria-label', 'Playback speed');
    for (const [value, label] of [[0.05, '0.05×'], [0.2, '0.2×'], [1, '1×'], [2, '2×']] as const) {
      const option = document.createElement('option'); option.value = String(value); option.textContent = label; speed.append(option);
    }
    speed.value = '0.2'; speed.addEventListener('change', () => this.playback.setTimeScale(Number(speed.value)));
    strip.append(this.pause, reset, inject, this.compareButton, speed); this.hosts.header.append(strip);
  }

  private buildSide(): void {
    this.hosts.side.replaceChildren();
    const intro = document.createElement('section'); intro.className = 'panel-section tokio-intro';
    intro.innerHTML = `<div class="panel-title">Tokio runtimes</div><p>A task is a future. A runtime polls ready tasks on its threads. An I/O wait frees a thread; a long synchronous poll holds it.</p>`;
    this.hosts.side.append(intro);
    const pauseLabel = document.createElement('label'); pauseLabel.className = 'tokio-auto-pause';
    const pauseToggle = document.createElement('input'); pauseToggle.type = 'checkbox'; pauseToggle.checked = this.pauseAtEnd;
    pauseToggle.addEventListener('change', () => { this.pauseAtEnd = pauseToggle.checked; });
    pauseLabel.append(pauseToggle, ' Pause when followed requests finish'); intro.append(pauseLabel);
    const presets = document.createElement('section'); presets.className = 'panel-section';
    if (this.panes.length > 1) {
      const tabs = document.createElement('div'); tabs.className = 'tokio-tabs';
      [0, 1].forEach(i => {
        const tab = this.button(`EDIT ${i ? 'B' : 'A'}`, () => { this.selected = i; this.buildSide(); });
        tab.classList.toggle('active', this.selected === i); tabs.append(tab);
      }); presets.append(tabs);
    }
    const grid = document.createElement('div'); grid.className = 'preset-grid';
    TOKIO_PRESETS.forEach(p => {
      const button = this.button(p.label, () => {
        const configs = this.panes.map(pane => ({ config: pane.sim.cfg, scenario: pane.scenario }));
        configs[this.selected] = { config: p.config, scenario: p.id }; this.reset(configs);
      });
      button.classList.toggle('active', this.panes[this.selected].scenario === p.id); grid.append(button);
    });
    const note = document.createElement('p'); note.className = 'tokio-note'; note.textContent = tokioPreset(this.panes[this.selected].scenario).note;
    const experiment = this.button('COMPARE INLINE / OFFLOAD', () => this.reset(['local-blocked', 'offloaded'].map(id => ({ config: tokioPreset(id).config, scenario: id }))));
    experiment.classList.add('tokio-experiment'); presets.append(grid, note, experiment); this.hosts.side.append(presets);
    const controls = document.createElement('section'); controls.className = 'panel-section';
    const hint = document.createElement('p'); hint.className = 'tokio-note'; hint.textContent = 'Settings start a fresh run. Compare panes use the same clock; settings are independent. All durations are illustrative.'; controls.append(hint);
    for (const group of new Set(TOKIO_SETTINGS.map(s => s.group))) {
      const details = document.createElement('details'); details.className = 'knob-group'; details.open = group === 'Runtime layout' || group === 'Heavy work';
      const summary = document.createElement('summary'); summary.textContent = group; details.append(summary);
      for (const s of TOKIO_SETTINGS.filter(s => s.group === group)) {
        const row = document.createElement('div'); row.className = 'knob-row';
        const label = document.createElement('label'); label.className = 'knob-top'; label.htmlFor = `tokio-${s.key}`;
        const name = document.createElement('span'); name.className = 'knob-label'; name.textContent = s.label;
        const value = document.createElement('span'); value.className = 'knob-value'; label.append(name, value);
        let input: HTMLInputElement | HTMLSelectElement;
        const cfg = this.panes[this.selected].sim.cfg;
        if ('choices' in s) {
          const select = document.createElement('select'); select.className = 'tokio-select';
          s.choices.forEach(c => { const option = document.createElement('option'); option.value = c.value; option.textContent = c.label; select.append(option); });
          select.value = cfg[s.key]; input = select;
        } else {
          const range = document.createElement('input'); range.type = 'range'; range.min = String(s.min); range.max = String(s.max); range.step = String(s.step); range.value = String(cfg[s.key]);
          value.textContent = `${range.value}${s.unit ?? ''}`; range.addEventListener('input', () => { value.textContent = `${range.value}${s.unit ?? ''}`; }); input = range;
        }
        input.id = `tokio-${s.key}`; input.title = s.help;
        input.addEventListener('change', () => {
          const sideScroll = this.hosts.side.scrollTop;
          const open = [...controls.querySelectorAll<HTMLDetailsElement>('.knob-group[open]')].map(d => d.querySelector('summary')!.textContent);
          const configs = this.panes.map(p => ({ config: structuredClone(p.sim.cfg), scenario: p.scenario }));
          Object.assign(configs[this.selected].config, { [s.key]: 'choices' in s ? input.value : Number(input.value) });
          this.reset(configs);
          this.hosts.side.querySelectorAll<HTMLDetailsElement>('.knob-group').forEach(d => { d.open = open.includes(d.querySelector('summary')!.textContent); });
          this.hosts.side.scrollTop = sideScroll;
          this.hosts.side.querySelector<HTMLElement>(`#tokio-${s.key}`)?.focus({ preventScroll: true });
        });
        row.append(label, input);
        const help = document.createElement('details'); help.className = 'tokio-setting-help';
        const helpTitle = document.createElement('summary'); helpTitle.textContent = 'How this works';
        const helpText = document.createElement('p'); helpText.textContent = s.help; help.append(helpTitle, helpText); row.append(help);
        details.append(row);
      }
      controls.append(details);
    }
    this.hosts.side.append(controls);
    const guide = document.createElement('section'); guide.className = 'panel-section tokio-guide';
    guide.innerHTML = `<details open><summary>Read the model</summary>
      <p><b>Your topology.</b> Accept runs on a distinct runtime, then hands the socket to one single-thread runtime per modeled core. Core affinity is assumed; the shared scenario is an explicit alternative.</p>
      <p><b>Global is an application role.</b> Tokio does not provide an automatic process-wide runtime. tokio::spawn uses the current runtime; an explicit Handle selects another one.</p>
      <p><b>Pending → driver → wake → poll.</b> Readiness must be processed by the registered I/O driver. A wake then makes work eligible; it does not immediately execute a future. OS readiness-to-poll includes driver, notification, and scheduler delays.</p>
      <p><b>Runtime boundaries.</b> Global workers can share tasks within that runtime. Local runtimes cannot steal from each other. current_thread alone does not enable !Send tasks; use a LocalSet with spawn_local when needed.</p>
      <p><b>Socket ownership.</b> Select either destination re-registration (into_std / from_std), or moving the existing Tokio TcpStream while keeping its original driver. The latter sends readiness wakeups across runtimes without moving the request task.</p>
      <p><b>Bounded handoff.</b> Full channels use try_send → close here. Awaiting send instead would slow the accept loop. Active-request caps are application policy.</p>
      <p><b>Model limits.</b> One FIFO ready queue stands in for each runtime’s scheduling queues; exact work stealing, LIFO slots and driver check intervals are omitted. A driver can service readiness when a worker is between polls. Threads have independent capacity; OS CPU contention, TCP retries and blocking-pool startup costs are omitted. Memory estimates explain retention and ownership, not measured RSS, cache misses or NUMA placement.</p>
      <p><a href="https://docs.rs/tokio/latest/tokio/runtime/index.html" target="_blank" rel="noreferrer">Tokio runtime docs ↗</a> · <a href="https://tokio.rs/tokio/topics/bridging" target="_blank" rel="noreferrer">Current-thread runtimes ↗</a> · <a href="https://docs.rs/tokio/latest/tokio/task/fn.spawn_blocking.html" target="_blank" rel="noreferrer">spawn_blocking ↗</a></p>
    </details>`;
    this.hosts.side.append(guide);
  }
}
