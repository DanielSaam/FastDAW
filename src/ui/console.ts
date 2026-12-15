// Mastering-Konsole: die Master-Sektion als großes Pult (Entwurf A, mockups/mastering.html).
//
//   Kopf      ◀ MIX · MASTERING CONSOLE · Transport · Zeit · ZIEL · A/B · VERGLEICH · ✕
//   Bridge    VU L/R · Lautheit (I, M, S, LRA, TP, Ziel) · Phase · GR Bus-Kompressor / Limiter
//             (Desktop zusätzlich Spektrum und Short-Term-Verlauf)
//   Pult      INPUT · M/S MASTER EQ · BUS COMPRESSOR · STEREO · LIMITER · OUTPUT (Fader + Peak/RMS)
//
// Im Browser liegt die Konsole bildschirmfüllend über dem Mixer; in der Desktop-App kann sie
// zusätzlich in einem eigenen Fenster laufen (ConsoleHost über Tauri-Ereignisse, consolewin.ts).
// Hochkant stehen die Module untereinander (scrollbar), der Ausgangsfader bleibt rechts.
import './console.css';
import type { App } from '../app';
import {
  BASS_MONO_FREQS,
  BUS_ATTACKS,
  BUS_MAKEUP,
  BUS_MIX,
  BUS_RATIOS,
  BUS_RELEASES,
  BUS_THRESHOLD,
  type EqChannel,
  LIMIT_CEILING,
  LIMIT_GAIN,
  LOUDNESS_TARGETS,
  MASTER_EQ_BANDS,
  MASTER_EQ_GAIN,
  MASTER_HPF_FREQS,
  type MasterBus,
  type Range,
  TRIM_RANGE,
  WIDTH_RANGE,
  formatAttack,
  formatDbSigned,
  formatHz,
  formatRatio,
  formatRelease,
  formatWidth,
  loudnessTarget,
  rangeFromNorm,
  rangeToNorm,
  stepFromNorm,
  stepToNorm,
  switchAb,
} from '../master';
import { type LoudnessReadout, formatLufs } from '../loudness';
import { masterEqResponse } from '../audio/masteringdsp';
import { Fader, RotaryKnob, VuMeter, formatDb, observeSize, setText } from './controls';
import { GrNeedle, PeakRmsMeter } from './master';
import { isPortrait } from './portrait';
import { SPEC_TILT, specFreq, spectrumPoints } from '../spectrum';
import {
  FACTORY_PRESETS,
  type MasterPreset,
  NEUTRAL_STYLE,
  applyPreset,
  findPreset,
  loadUserPresets,
  presetFrom,
  presetModified,
  saveUserPresets,
  storeUserPreset,
} from '../masterpresets';
import { ASSIST_MIN_S, AssistMeter, suggestMaster } from '../masterassist';
import { popupMenu } from './menu';
import { renameDialog } from './rename';

export type TransportCmd = 'play' | 'stop' | 'start' | 'loop';

/** Was die Konsole von der App braucht (im eigenen Desktop-Fenster über Ereignisse nachgebaut) */
export interface ConsoleHost {
  readonly master: MasterBus;
  readonly masterDb: number;
  readonly mono: boolean;
  readonly compareDb: number | null;
  readonly playing: boolean;
  readonly loopOn: boolean;
  /** Timeline-Position (s) */
  readonly position: number;
  readonly loudness: LoudnessReadout;
  /** Pegel hinter dem Limiter (AnalyserNode oder Nachbau) */
  readonly meters: readonly [AnalyserNode, AnalyserNode];
  /** Pegelreduktion Bus-Kompressor, Limiter (dB) */
  readonly gr: readonly [number, number];
  readonly sampleRate: number;
  /** Spektrum hinter dem Limiter: SPEC_POINTS Werte (dBFS) von 20 Hz bis 20 kHz, logarithmisch; null = keins */
  spectrum(): Float32Array | null;
  edit(fn: (m: MasterBus) => void): void;
  setMasterDb(db: number): void;
  toggleMono(): void;
  toggleCompare(): void;
  resetLoudness(): void;
  transport(cmd: TransportCmd): void;
  openFx(): void;
}

/** Die Konsole im selben Fenster wie die App */
export class LocalHost implements ConsoleHost {
  constructor(
    private app: App,
    private fx: () => void,
  ) {}
  get master() {
    return this.app.project.master;
  }
  get masterDb() {
    return this.app.project.masterDb;
  }
  get mono() {
    return this.app.engine.mono;
  }
  get compareDb() {
    return this.app.compareDb;
  }
  get playing() {
    return this.app.engine.playing;
  }
  get loopOn() {
    return this.app.project.loopOn;
  }
  get position() {
    return this.app.position;
  }
  get loudness() {
    return this.app.loudOut.readout();
  }
  get meters() {
    return this.app.engine.masterMeters;
  }
  get gr(): [number, number] {
    return [this.app.engine.bus.compGr, this.app.engine.bus.limitGr];
  }
  get sampleRate() {
    return this.app.engine.ctx.sampleRate;
  }
  private buf = new Float32Array(4096);
  spectrum() {
    if (!this.app.engine.readScope(this.buf)) return null;
    return spectrumPoints(this.buf, this.sampleRate);
  }
  edit(fn: (m: MasterBus) => void) {
    fn(this.app.project.master);
    this.app.changed();
  }
  setMasterDb(db: number) {
    this.app.project.masterDb = db;
    this.app.changed();
  }
  toggleMono() {
    this.app.toggleMono();
  }
  toggleCompare() {
    this.app.toggleCompare();
  }
  resetLoudness() {
    this.app.resetLoudness();
    this.app.emit();
  }
  transport(cmd: TransportCmd) {
    if (cmd === 'play') void this.app.togglePlay();
    else if (cmd === 'stop') {
      if (this.app.engine.playing) void this.app.togglePlay();
    } else if (cmd === 'start') this.app.rewindToStart();
    else this.app.toggleLoop();
  }
  openFx() {
    this.fx();
  }
}

// ---------------------------------------------------------------- Bausteine

type Form = 'land' | 'port' | 'desk';

interface Ctrl {
  knob: RotaryKnob;
  value: HTMLElement;
  name: string;
  read(m: MasterBus): { norm: number; text: string };
  write(m: MasterBus, n: number): void;
}

const SVG = {
  start: '<svg viewBox="0 0 24 24"><rect x="4" y="5" width="2.5" height="14"></rect><path d="M20 5v14L8 12z"></path></svg>',
  stop: '<svg viewBox="0 0 24 24"><rect x="5" y="5" width="14" height="14"></rect></svg>',
  play: '<svg viewBox="0 0 24 24"><path d="M6 4v16l14-8z"></path></svg>',
  loop: '<svg viewBox="0 0 24 24"><path d="M7 7h9l-2-2 1.4-1.4L20 8l-4.6 4.4L14 11l2-2H7a2 2 0 00-2 2v1H3v-1a4 4 0 014-4zm10 10H8l2 2-1.4 1.4L4 16l4.6-4.4L10 13l-2 2h9a2 2 0 002-2v-1h2v1a4 4 0 01-4 4z"></path></svg>',
};

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', html = ''): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html) e.innerHTML = html;
  return e;
}

function ranged(r: Range, get: (m: MasterBus) => number, set: (m: MasterBus, v: number) => void, fmt: (v: number) => string, step = 0.1) {
  return {
    read: (m: MasterBus) => ({ norm: rangeToNorm(r, get(m)), text: fmt(get(m)) }),
    write: (m: MasterBus, n: number) => set(m, Math.round(rangeFromNorm(r, n, 3) / step) * step),
  };
}

function stepped(options: readonly number[], get: (m: MasterBus) => number, set: (m: MasterBus, v: number) => void, fmt: (v: number) => string) {
  return {
    read: (m: MasterBus) => {
      const i = Math.max(0, options.indexOf(get(m)));
      return { norm: stepToNorm(i, options.length), text: fmt(get(m)) };
    },
    write: (m: MasterBus, n: number) => set(m, options[stepFromNorm(n, options.length)]),
  };
}

/** Stufen der GR-Leisten (dB) */
const LIMIT_STEPS = [1, 2, 3, 6, 9, 12] as const;

const fmtDb1 = (v: number) => `${v.toFixed(1)} dB`;
const CH_LABEL: Record<EqChannel, string> = { ms: 'M+S', m: 'MID', s: 'SIDE' };
const CH_NEXT: Record<EqChannel, EqChannel> = { ms: 'm', m: 's', s: 'ms' };

// ---------------------------------------------------------------- Konsole

export class MasteringConsole {
  readonly el: HTMLElement;
  private open_ = false;
  private ctrls: Ctrl[] = [];
  private touched: Ctrl | null = null;
  private form: Form = 'land';
  private size;
  private vus: [VuMeter, VuMeter];
  private needles: [GrNeedle, GrNeedle];
  private out = new PeakRmsMeter();
  private fader = new Fader({ master: true });
  private faderLcd = h('div', 'lcd mc-out-val');
  private lufsEl: HTMLElement;
  private corrLeds: HTMLElement[] = [];
  private counter: HTMLElement;
  private btn: Record<string, HTMLElement> = {};
  /** Laufende Analyse des Assistenten */
  private assist: { meter: AssistMeter; secs: number; started: boolean } | null = null;
  private toast = h('div', 'mc-toast hidden');
  private toastTimer = 0;
  private chips: HTMLButtonElement[] = [];
  private limitLeds: HTMLElement[] = [];
  private grBox!: HTMLElement;
  private grWraps: HTMLElement[] = [];
  private corr: HTMLElement;
  private lufsBox: HTMLElement;
  private corrSlot = h('div', 'mc-corr-slot');
  private bridge: HTMLElement;
  private desk: HTMLElement;
  private scroll: HTMLElement;
  private mods: Record<string, HTMLElement> = {};
  private scopes: HTMLElement;
  private spectrum: HTMLCanvasElement;
  private history: HTMLCanvasElement;
  private histVals: number[] = [];
  private histAt = 0;
  private scopeSmooth = new Float32Array(0);
  private eqView = h('div', 'lcd mc-eqview');
  private eqSpec = h('canvas', 'mc-eqspec');
  private eqCurve = h('canvas', 'mc-eqcurve');
  private eqKey = '';
  /** Leere Anzeigen (ohne Signal) nur einmal je Größe zeichnen */
  private idleKey = '';
  /** Schließen (im eigenen Fenster: Fenster zu) */
  onClose: () => void = () => {};
  /** Finger/Maus gerade auf einem Bedienelement (Fernsteuerung überschreibt dann nichts) */
  busy = false;

  constructor(
    private host: ConsoleHost,
    private opts: { window?: boolean; detach?: () => void } = {},
  ) {
    this.el = h('div', 'mc-root hidden');
    this.el.setAttribute('role', 'dialog');
    this.el.setAttribute('aria-label', 'Mastering-Konsole');
    if (opts.window) this.el.classList.add('mc-window');
    this.size = observeSize(this.el);
    this.el.addEventListener('pointerdown', () => (this.busy = true), true);
    const up = () => (this.busy = false);
    window.addEventListener('pointerup', up, true);
    window.addEventListener('pointercancel', up, true);

    // Kopf
    const head = h('header', 'mc-head');
    head.innerHTML = `
      <button class="seg-btn mc-back" aria-label="Zurück zum Mixer">◀ MIX</button>
      <div class="mc-brand"><b>MASTERING</b><span>CONSOLE</span></div>
      <button class="lcd mc-pset" aria-label="Mastering-Preset"><small>PRESET</small><span></span></button>
      <div class="transport mc-transport">
        <button class="tp mc-tp-start" aria-label="Zum Anfang">${SVG.start}</button>
        <button class="tp mc-tp-stop" aria-label="Stopp">${SVG.stop}</button>
        <button class="tp tp-play mc-tp-play" aria-label="Wiedergabe">${SVG.play}</button>
        <button class="tp mc-loop" aria-label="Loop">${SVG.loop}</button>
      </div>
      <div class="counter lcd mc-counter"><div class="counter-main"></div></div>
      <button class="lcd mc-goal" aria-label="Lautheitsziel wechseln"><small>ZIEL</small><span></span></button>
      <div class="mc-ab">
        <button class="hw-btn mc-btn mc-auto" title="Assistent: Song einmal anhören, dann Einstellungen für das Ziel vorschlagen"><span>AUTO</span></button>
        <button class="hw-btn mc-btn mc-ab-btn" data-ab="a"><span>A</span></button>
        <button class="hw-btn mc-btn mc-ab-btn" data-ab="b"><span>B</span></button>
        <button class="hw-btn mc-btn mc-cmp" title="Master umgehen, gleich laut (Lautheitsausgleich)"><span>VERGLEICH</span></button>
      </div>
      ${opts.detach ? '<button class="seg-btn mc-detach" title="In eigenem Fenster öffnen (zweiter Bildschirm)">⧉ FENSTER</button>' : ''}
      <button class="eq-close mc-close" aria-label="Schließen">✕</button>`;
    const q = <T extends HTMLElement>(sel: string, root: ParentNode = head) => root.querySelector<T>(sel)!;
    q('.mc-back').onclick = q('.mc-close').onclick = () => this.close();
    if (opts.detach) {
      const detach = opts.detach;
      q('.mc-detach').onclick = () => {
        this.close();
        detach();
      };
    }
    q('.mc-tp-start').onclick = () => host.transport('start');
    q('.mc-tp-stop').onclick = () => host.transport('stop');
    q('.mc-tp-play').onclick = () => host.transport('play');
    q('.mc-loop').onclick = () => host.transport('loop');
    this.btn.play = q('.mc-tp-play');
    this.btn.loop = q('.mc-loop');
    this.counter = q('.counter-main');
    this.btn.goal = q('.mc-goal');
    this.btn.goal.onclick = () =>
      host.edit((m) => {
        const i = LOUDNESS_TARGETS.findIndex((t) => t.id === m.target);
        m.target = LOUDNESS_TARGETS[(i + 1) % LOUDNESS_TARGETS.length].id;
      });
    for (const b of head.querySelectorAll<HTMLElement>('.mc-ab-btn')) {
      this.btn[`ab-${b.dataset.ab}`] = b;
      b.onclick = () => host.edit((m) => switchAb(m, b.dataset.ab as 'a' | 'b'));
    }
    this.btn.cmp = q('.mc-cmp');
    this.btn.cmp.onclick = () => host.toggleCompare();
    this.btn.pset = q('.mc-pset');
    this.btn.pset.onclick = () => void this.presetMenu();
    this.btn.auto = q('.mc-auto');
    this.btn.auto.onclick = () => this.toggleAssist();

    // Meterbridge
    this.bridge = h('div', 'mc-bridge');
    const vuBox = h('div', 'mc-vubox');
    this.vus = [new VuMeter('L'), new VuMeter('R')];
    for (const v of this.vus) {
      v.el.classList.add('mc-vu');
      vuBox.append(v.el);
    }
    const lufsBox = (this.lufsBox = h('div', 'mc-lufsbox'));
    this.lufsEl = h('button', 'lcd mc-lufs');
    this.lufsEl.title = 'Antippen: Messung neu beginnen';
    this.lufsEl.innerHTML = `
      <div class="mc-lufs-main"><small>INTEGRATED</small><b class="v-i"></b><span>LUFS</span></div>
      <div class="mc-lufs-row"><span><small>M</small><i class="v-m"></i></span><span><small>S</small><i class="v-s"></i></span><span><small>LRA</small><i class="v-lra"></i></span><span class="mc-tpv"><small>TP</small><i class="v-tp"></i></span></div>
      <div class="mc-target"><div class="mc-target-bar"><i></i><b></b></div><div class="mc-target-scale"><span>-24</span><span>-18</span><span>-14</span><span>-9</span><span>-6</span></div></div>`;
    this.lufsEl.onclick = () => host.resetLoudness();
    const corr = (this.corr = h('div', 'mc-corr'));
    const leds = h('div', 'mc-corr-leds');
    for (let i = 0; i <= 20; i++) {
      const v = -1 + i * 0.1;
      const led = h('i', v < -0.05 ? 'red' : v < 0.25 ? 'yellow' : 'green');
      leds.append(led);
      this.corrLeds.push(led);
    }
    corr.append(leds, h('div', 'mc-corr-scale', '<span>-1</span><span>0</span><span>+1</span>'), h('div', 'mc-corr-label', 'PHASE'));
    lufsBox.append(this.lufsEl, corr);
    this.scopes = h('div', 'mc-scopes');
    this.spectrum = h('canvas', 'lcd mc-spectrum');
    this.history = h('canvas', 'lcd mc-history');
    this.scopes.append(this.spectrum, this.history);
    const grBox = (this.grBox = h('div', 'mc-grbox'));
    this.needles = [new GrNeedle(true), new GrNeedle(true)];
    ['BUS COMP', 'LIMITER'].forEach((label, i) => {
      const w = h('div', 'mc-gr');
      w.append(this.needles[i].el, h('div', 'mc-gr-label', label));
      grBox.append(w);
      this.grWraps.push(w);
    });
    this.bridge.append(vuBox, lufsBox, this.scopes, grBox);

    // Pult
    this.desk = h('div', 'mc-desk');
    this.scroll = h('div', 'mc-scroll');
    this.buildModules();
    this.el.append(head, this.bridge, this.desk, this.toast);
    this.toast.onclick = () => this.toast.classList.add('hidden');
    this.layout();
  }

  // ---------- Module ----------

  private knob(parent: HTMLElement, name: string, label: string, color: string, io: Pick<Ctrl, 'read' | 'write'>, opts: { def?: number; detent?: boolean; small?: boolean } = {}): void {
    const knob = new RotaryKnob({ label, color, size: 'sm', def: opts.def ?? 0.5, detent: opts.detent });
    const wrap = h('div', `mc-knob${opts.small ? ' mc-k-xs' : ''}`);
    const value = h('div', 'mc-val');
    wrap.append(knob.el, value);
    parent.append(wrap);
    const c: Ctrl = { knob, value, name, ...io };
    knob.onChange = (n) => this.host.edit((m) => c.write(m, n));
    knob.onTouch = (active) => {
      this.touched = active ? c : null;
    };
    this.ctrls.push(c);
  }

  /** Pegelreduktions-Leiste (gelb, ab 6 dB rot) */
  private grLeds(steps: readonly number[], into: HTMLElement[]): HTMLElement {
    const leds = h('div', 'mc-limleds');
    leds.append(h('b', 'mc-limleds-label', 'GR'));
    for (const db of steps) {
      const i = h('i', db >= 6 ? 'red' : 'yellow', `<span>${db}</span>`);
      leds.append(i);
      into.push(i);
    }
    return leds;
  }

  private hwBtn(cls: string, label: string, onclick: () => void, title = ''): HTMLElement {
    const b = h('button', `hw-btn mc-btn ${cls}`, `<span>${label}</span>`);
    if (title) b.title = title;
    b.onclick = onclick;
    return b;
  }

  private module(key: string, title: string, color: string): { mod: HTMLElement; body: HTMLElement } {
    const mod = h('section', `mc-mod mc-${key}`);
    mod.style.setProperty('--band', color);
    mod.append(h('div', 'mc-mod-label', title));
    const body = h('div', 'mc-mod-body');
    mod.append(body);
    this.mods[key] = mod;
    return { mod, body };
  }

  private buildModules(): void {
    const host = this.host;
    // Hauptknöpfe tragen die Farbe ihres Moduls, Nebenknöpfe (Frequenz, Zeiten, Verhältnis) sind graphitgrau
    const GRAPHITE = '#4b5058';
    // INPUT
    {
      const { body } = this.module('input', 'INPUT', '#c9ccd1');
      const k = h('div', 'mc-knobs');
      this.knob(k, 'TRIM', 'TRIM', '#c9ccd1', ranged(TRIM_RANGE, (m) => m.input.trim, (m, v) => (m.input.trim = v), formatDbSigned, 0.5), { detent: true });
      const foot = h('div', 'mc-foot mc-foot-col');
      this.btn.phaseL = this.hwBtn('mc-sc', 'Ø L', () => host.edit((m) => (m.input.phaseL = !m.input.phaseL)), 'Phase links drehen');
      this.btn.phaseR = this.hwBtn('mc-sc', 'Ø R', () => host.edit((m) => (m.input.phaseR = !m.input.phaseR)), 'Phase rechts drehen');
      foot.append(this.btn.phaseL, this.btn.phaseR);
      body.append(k, foot);
    }
    // EQ
    {
      const { body } = this.module('eq', 'M/S MASTER EQ', '#63f0ff');
      const bands = h('div', 'mc-bands');
      const hpf = h('div', 'mc-band mc-band-hpf');
      hpf.append(h('div', 'mc-band-name', 'HPF'));
      this.knob(hpf, 'HPF', 'FREQ', GRAPHITE, stepped(MASTER_HPF_FREQS, (m) => m.eq.hpf, (m, v) => (m.eq.hpf = v), formatHz), { def: 0, small: true });
      bands.append(hpf);
      MASTER_EQ_BANDS.forEach((spec, i) => {
        const col = h('div', 'mc-band');
        col.append(h('div', 'mc-band-name', spec.name + (spec.type === 'peaking' ? '' : ' <i>⌐</i>')));
        const gr: Range = { min: -MASTER_EQ_GAIN, max: MASTER_EQ_GAIN, def: 0 };
        this.knob(col, `${spec.name} GAIN`, 'GAIN', spec.color, ranged(gr, (m) => m.eq.bands[i].gain, (m, v) => (m.eq.bands[i].gain = v), formatDbSigned, 0.5), { detent: true });
        this.knob(col, `${spec.name} FREQ`, 'FREQ', GRAPHITE, stepped(spec.freqs, (m) => m.eq.bands[i].freq, (m, v) => (m.eq.bands[i].freq = v), formatHz), { def: stepToNorm(spec.freqs.indexOf(spec.def), spec.freqs.length), small: true });
        const chip = h('button', 'mc-chip');
        chip.title = 'Band wirkt auf Mitte + Seite, nur Mitte oder nur Seite';
        chip.onclick = () => host.edit((m) => (m.eq.bands[i].ch = CH_NEXT[m.eq.bands[i].ch]));
        this.chips.push(chip);
        col.append(chip);
        bands.append(col);
      });
      const foot = h('div', 'mc-foot');
      this.btn.eq = this.hwBtn('mc-in', 'IN', () => host.edit((m) => (m.eq.on = !m.eq.on)));
      foot.append(this.btn.eq, h('div', 'mc-foot-txt', 'M/S je Band · ±6 dB'));
      this.eqView.append(this.eqSpec, this.eqCurve);
      body.append(this.eqView, bands, foot);
    }
    // BUS COMP
    {
      const { body } = this.module('comp', 'BUS COMPRESSOR', '#e0a040');
      const k = h('div', 'mc-knobs mc-comp-knobs');
      this.knob(k, 'THRESHOLD', 'THRESH', '#e0a040', ranged(BUS_THRESHOLD, (m) => m.comp.threshold, (m, v) => (m.comp.threshold = v), fmtDb1), { def: rangeToNorm(BUS_THRESHOLD, BUS_THRESHOLD.def) });
      this.knob(k, 'RATIO', 'RATIO', GRAPHITE, stepped(BUS_RATIOS, (m) => m.comp.ratio, (m, v) => (m.comp.ratio = v), formatRatio), { def: stepToNorm(1, BUS_RATIOS.length) });
      this.knob(k, 'ATTACK', 'ATTACK', GRAPHITE, stepped(BUS_ATTACKS, (m) => m.comp.attack, (m, v) => (m.comp.attack = v), formatAttack), { def: stepToNorm(4, BUS_ATTACKS.length) });
      this.knob(k, 'RELEASE', 'RELEASE', GRAPHITE, stepped(BUS_RELEASES, (m) => m.comp.release, (m, v) => (m.comp.release = v), formatRelease), { def: 1 });
      this.knob(k, 'MAKE-UP', 'MAKE-UP', '#e0a040', ranged(BUS_MAKEUP, (m) => m.comp.makeup, (m, v) => (m.comp.makeup = v), formatDbSigned), { def: 0 });
      this.knob(k, 'MIX', 'MIX', GRAPHITE, ranged(BUS_MIX, (m) => m.comp.mix, (m, v) => (m.comp.mix = v), (v) => `${Math.round(v)} %`, 1), { def: 1 });
      const foot = h('div', 'mc-foot');
      this.btn.comp = this.hwBtn('mc-in', 'IN', () => host.edit((m) => (m.comp.on = !m.comp.on)));
      this.btn.sc = this.hwBtn('mc-sc', 'SC HPF', () => host.edit((m) => (m.comp.scHpf = !m.comp.scHpf)), 'Sidechain-Hochpass 90 Hz: Bässe pumpen nicht');
      this.btn.fx = this.hwBtn('mc-fx', 'FX RACK', () => host.openFx(), 'FX-Rack der Summe (hinter dem Kompressor)');
      foot.append(this.btn.comp, this.btn.sc, this.btn.fx);
      body.append(k, foot);
    }
    // STEREO
    {
      const { body } = this.module('stereo', 'STEREO', '#4aa3df');
      const k = h('div', 'mc-knobs');
      this.knob(k, 'WIDTH', 'WIDTH', '#4aa3df', ranged(WIDTH_RANGE, (m) => m.width.amount, (m, v) => (m.width.amount = v), formatWidth, 1), { def: 0.5, detent: true });
      this.knob(k, 'BASS MONO', 'BASS MONO', GRAPHITE, stepped(BASS_MONO_FREQS, (m) => m.width.bassMono, (m, v) => (m.width.bassMono = v), formatHz), { def: 0 });
      const foot = h('div', 'mc-foot');
      this.btn.width = this.hwBtn('mc-in', 'IN', () => host.edit((m) => (m.width.on = !m.width.on)));
      this.btn.mono = this.hwBtn('mc-mono', 'MONO', () => host.toggleMono(), 'Mono abhören (nur Lautsprecher, nicht im Export)');
      foot.append(this.btn.width, this.btn.mono);
      body.append(k, this.corrSlot, foot);
    }
    // LIMITER
    {
      const { body } = this.module('limit', 'LIMITER', '#e0483c');
      const k = h('div', 'mc-knobs');
      this.knob(k, 'GAIN', 'GAIN', '#e0483c', ranged(LIMIT_GAIN, (m) => m.limiter.gain, (m, v) => (m.limiter.gain = v), formatDbSigned), { def: 0 });
      this.knob(k, 'CEILING', 'CEILING', GRAPHITE, ranged(LIMIT_CEILING, (m) => m.limiter.ceiling, (m, v) => (m.limiter.ceiling = v), (v) => `${v.toFixed(1)} dBTP`), { def: rangeToNorm(LIMIT_CEILING, LIMIT_CEILING.def) });
      const leds = this.grLeds(LIMIT_STEPS, this.limitLeds);
      const foot = h('div', 'mc-foot');
      this.btn.limit = this.hwBtn('mc-in', 'IN', () => host.edit((m) => (m.limiter.on = !m.limiter.on)));
      foot.append(this.btn.limit, h('div', 'mc-tp', '<i class="led"></i>TRUE PEAK'));
      this.btn.tpLed = foot.querySelector('.mc-tp .led')!;
      body.append(k, leds, foot);
    }
    // OUTPUT
    {
      const { body } = this.module('output', 'OUTPUT', '#d8d0b8');
      const row = h('div', 'mc-out-row');
      row.append(this.fader.el, this.out.el);
      body.append(row, this.faderLcd);
      this.fader.onChange = (db) => {
        this.host.setMasterDb(db);
        this.faderLcd.textContent = formatDb(db);
      };
    }
  }

  /** Module je nach Format anordnen (hochkant: scrollbar untereinander, Ausgang rechts) */
  private layout(): void {
    const { w, h: hh } = this.size;
    const form: Form = isPortrait() ? 'port' : w >= 1200 && hh >= 700 ? 'desk' : 'land';
    if (form === this.form && this.desk.childElementCount) return;
    this.form = form;
    this.el.dataset.form = form;
    const cheek = () => h('div', 'mc-cheek');
    this.desk.replaceChildren();
    this.scroll.replaceChildren();
    const m = this.mods;
    if (form === 'port') {
      this.scroll.append(m.eq, m.comp, m.stereo, m.limit, m.input);
      this.desk.append(cheek(), this.scroll, m.output);
    } else this.desk.append(cheek(), m.input, m.eq, m.comp, m.stereo, m.limit, m.output, cheek());
    // Desktop: Phasen-Korrelation gehört ins STEREO-Modul (die Brücke bekommt mehr Platz für die Lautheit)
    // und die GR-Nadeln sitzen wie bei echten Bus-Kompressoren auf der Frontplatte ihres Moduls
    if (form === 'desk') {
      this.corrSlot.append(this.corr);
      m.comp.querySelector('.mc-mod-body')!.prepend(this.grWraps[0]);
      m.limit.querySelector('.mc-mod-body')!.prepend(this.grWraps[1]);
    } else {
      this.lufsBox.append(this.corr);
      this.grBox.append(...this.grWraps);
    }
    this.eqKey = '';
    this.idleKey = '';
  }

  // ---------- Öffnen / Anzeige ----------

  get isOpen(): boolean {
    return this.open_;
  }

  open(): void {
    this.open_ = true;
    this.el.classList.remove('hidden');
    this.render();
  }

  close(): void {
    if (this.opts.window) {
      this.onClose();
      return;
    }
    this.open_ = false;
    this.el.classList.add('hidden');
    this.onClose();
  }

  // ---------- Presets ----------

  private async presetMenu(): Promise<void> {
    const host = this.host;
    const user = loadUserPresets();
    const cur = host.master.preset;
    type Pick = { p: MasterPreset } | 'save' | 'delete';
    const items = [
      ...FACTORY_PRESETS.map((p) => ({ label: `${p.name}  ·  ${p.hint}`, value: { p } as Pick, checked: p.name === cur })),
      ...user.map((p, i) => ({ label: p.name, value: { p } as Pick, checked: p.name === cur, sep: i === 0 })),
      { label: 'Aktuelle Stellung als Preset speichern …', value: 'save' as Pick, sep: true },
      ...(user.length ? [{ label: 'Eigenes Preset löschen …', value: 'delete' as Pick, cls: 'danger' }] : []),
    ];
    const pick = await popupMenu<Pick>(this.btn.pset, items, 'MASTERING-PRESETS (setzt die aktuelle A/B-Stellung)');
    if (!pick) return;
    if (pick === 'save') {
      let name = await renameDialog('Preset speichern (gilt für alle Sessions)', cur && !findFactory(cur) ? cur : 'MEIN MASTER', 24);
      if (!name?.trim()) return;
      name = name.trim().toUpperCase();
      if (findFactory(name)) name = `${name.slice(0, 20)} (2)`;
      saveUserPresets(storeUserPreset(user, presetFrom(host.master, name)));
      host.edit((m) => (m.preset = name));
      this.showToast(`Preset „${name}“ gespeichert`);
    } else if (pick === 'delete') {
      const del = await popupMenu(this.btn.pset, user.map((p) => ({ label: p.name, value: p.name, cls: 'danger' })), 'EIGENES PRESET LÖSCHEN');
      if (!del) return;
      saveUserPresets(user.filter((p) => p.name !== del));
      this.showToast(`Preset „${del}“ gelöscht`);
    } else {
      host.edit((m) => applyPreset(m, pick.p));
      this.showToast(`${pick.p.name} geladen. A/B: die andere Stellung bleibt zum Vergleich.`);
    }
    this.render();
  }

  // ---------- Assistent ----------

  /** AUTO: Analyse starten; nochmal tippen beendet sie (und stoppt die Wiedergabe) */
  private toggleAssist(): void {
    const host = this.host;
    if (this.assist) {
      if (host.playing) host.transport('stop');
      else this.finishAssist();
      return;
    }
    if (host.compareDb !== null) host.toggleCompare();
    this.assist = { meter: new AssistMeter(), secs: 0, started: false };
    if (!host.playing) {
      host.transport('start');
      host.transport('play');
    }
    host.resetLoudness();
    this.showToast('AUTO hört zu: Song laufen lassen (mindestens 8 s, am besten den lautesten Teil). AUTO oder Stopp beendet.', 0);
    this.render();
  }

  private finishAssist(): void {
    const a = this.assist;
    if (!a) return;
    this.assist = null;
    const host = this.host;
    const spec = a.meter.spectrum();
    const r = host.loudness;
    if (!spec || a.secs < ASSIST_MIN_S || !Number.isFinite(r.integrated)) {
      this.showToast(`Zu kurz für einen Vorschlag: mindestens ${ASSIST_MIN_S} s Musik abspielen.`);
      this.render();
      return;
    }
    const style = findPreset(host.master.preset, loadUserPresets())?.style ?? NEUTRAL_STYLE;
    const res = suggestMaster(host.master, { spectrum: spec, loudness: r, correlation: a.meter.correlation(), masterDb: host.masterDb, style });
    const from = host.master.ab.slot;
    const to = from === 'a' ? 'b' : 'a';
    host.edit((m) => {
      switchAb(m, to);
      Object.assign(m, JSON.parse(JSON.stringify(res.snap)));
    });
    host.resetLoudness();
    this.showToast(`Vorschlag liegt auf ${to.toUpperCase()}, deine Stellung auf ${from.toUpperCase()}: ${res.notes.join(' · ')}. Nochmal AUTO verfeinert.`, 14000);
    this.render();
  }

  private showToast(text: string, ms = 6000): void {
    this.toast.textContent = text;
    this.toast.classList.remove('hidden');
    clearTimeout(this.toastTimer);
    if (ms) this.toastTimer = window.setTimeout(() => this.toast.classList.add('hidden'), ms);
  }

  render(): void {
    if (!this.open_) return;
    const host = this.host;
    const m = host.master;
    for (const c of this.ctrls) {
      const { norm, text } = c.read(m);
      if (c !== this.touched) c.knob.set(norm);
      c.value.textContent = text;
    }
    const on = (el: HTMLElement | undefined, v: boolean) => el?.classList.toggle('on', v);
    on(this.btn.eq, m.eq.on);
    on(this.btn.comp, m.comp.on);
    on(this.btn.sc, m.comp.scHpf);
    on(this.btn.width, m.width.on);
    on(this.btn.limit, m.limiter.on);
    on(this.btn.mono, host.mono);
    on(this.btn.phaseL, m.input.phaseL);
    on(this.btn.phaseR, m.input.phaseR);
    on(this.btn.fx, m.fx.some((u) => u.on));
    on(this.btn['ab-a'], m.ab.slot === 'a');
    on(this.btn['ab-b'], m.ab.slot === 'b');
    on(this.btn.cmp, host.compareDb !== null);
    this.btn.cmp.title = host.compareDb !== null ? `Vergleich: unbearbeitet ${formatDbSigned(host.compareDb)}` : 'Master umgehen, gleich laut (Lautheitsausgleich)';
    this.btn.fx.querySelector('span')!.textContent = m.fx.length ? `FX RACK ${m.fx.length}` : 'FX RACK';
    for (const [key, sec] of [['eq', m.eq.on], ['comp', m.comp.on], ['stereo', m.width.on], ['limit', m.limiter.on]] as const) this.mods[key].classList.toggle('mc-out', !sec);
    m.eq.bands.forEach((b, i) => {
      const chip = this.chips[i];
      chip.textContent = CH_LABEL[b.ch];
      chip.classList.toggle('mid', b.ch === 'm');
      chip.classList.toggle('side', b.ch === 's');
    });
    const t = loudnessTarget(m.target);
    this.btn.goal.querySelector('span')!.textContent = `${t.label} ${t.lufs}`;
    const ps = m.preset ? findPreset(m.preset, loadUserPresets()) : undefined;
    this.btn.pset.querySelector('span')!.textContent = m.preset ? m.preset + (presetModified(m, ps) ? ' *' : '') : '—';
    this.btn.pset.title = m.preset ? `Preset ${m.preset}${presetModified(m, ps) ? ' (verändert)' : ''}` : 'Kein Preset geladen';
    // VUs auf das Ziel kalibriert: 0 VU = Ziel-Lautheit (sonst stünden sie beim fertigen Master am Anschlag)
    for (const v of this.vus) v.ref = t.lufs;
    this.drawEq(m);
    // Zielmarke auf dem Balken (-24 … -6 LUFS)
    this.lufsEl.querySelector<HTMLElement>('.mc-target-bar b')!.style.left = `${((t.lufs + 24) / 18) * 100}%`;
    if (!this.fader.touched) this.fader.setDb(host.masterDb);
    this.faderLcd.textContent = formatDb(host.masterDb);
    this.btn.play.classList.toggle('on', host.playing);
    this.btn.loop.classList.toggle('on', host.loopOn);
  }

  /** Jedes Bild: Meter, Lautheit, Zeit */
  tick(dt: number): void {
    if (!this.open_) return;
    this.layout();
    const host = this.host;
    if (this.assist) {
      const a = this.assist;
      if (host.playing) {
        a.started = true;
        a.secs += dt;
        a.meter.add(host.spectrum(), host.loudness);
      } else if (a.started) this.finishAssist();
      const label = this.btn.auto.querySelector('span')!;
      if (this.assist) setText(label, `${Math.floor(a.secs)} s`);
    }
    this.btn.auto.classList.toggle('on', !!this.assist);
    this.btn.auto.classList.toggle('blink', !!this.assist);
    if (!this.assist) setText(this.btn.auto.querySelector('span')!, 'AUTO');
    const meters = host.meters;
    this.vus[0].update(meters[0], dt);
    this.vus[1].update(meters[1], dt);
    this.out.update(meters, dt);
    const [cg, lg] = host.gr;
    this.needles[0].update(cg, dt);
    this.needles[1].update(lg, dt);
    LIMIT_STEPS.forEach((db, i) => this.limitLeds[i].classList.toggle('on', lg >= db - 0.25));
    const pos = host.position;
    const min = Math.floor(pos / 60);
    const sec = pos - min * 60;
    setText(this.counter, `${String(min).padStart(2)}:${sec.toFixed(1).padStart(4, '0')}`);
    this.btn.play.classList.toggle('on', host.playing);
    this.showLoudness(host.loudness);
    if (this.form === 'desk') {
      this.drawScopes(host.loudness);
      this.drawEq(host.master);
    }
  }

  private showLoudness(r: LoudnessReadout): void {
    const q = (s: string) => this.lufsEl.querySelector<HTMLElement>(s)!;
    const set = (s: string, v: string) => setText(q(s), v);
    set('.v-i', formatLufs(r.integrated));
    set('.v-m', formatLufs(r.momentary));
    set('.v-s', formatLufs(r.shortTerm));
    set('.v-lra', r.seconds >= 3 ? r.lra.toFixed(1) : '--.-');
    set('.v-tp', formatLufs(r.truePeak));
    const t = loudnessTarget(this.host.master.target);
    // Über der Empfehlung (kleine Toleranz: der Limiter hält die Decke auf Rundung genau)
    const over = r.truePeak > t.tp + 0.05;
    q('.mc-tpv').classList.toggle('over', over);
    this.btn.tpLed.classList.toggle('on', over);
    // Balken: Short-Term, damit er sich bewegt; Integrated steht groß daneben
    const bar = Number.isFinite(r.shortTerm) ? Math.min(100, Math.max(0, ((r.shortTerm + 24) / 18) * 100)) : 0;
    const fill = q('.mc-target-bar i');
    if (fill.style.width !== `${bar}%`) fill.style.width = `${bar}%`;
    // Korrelation: Lämpchen um den Wert
    const c = r.correlation;
    this.corrLeds.forEach((led, i) => led.classList.toggle('on', Math.abs(-1 + i * 0.1 - c) < 0.06));
  }

  /** Frequenzgang des EQs (Mitte bernstein, Seite türkis); nur sichtbar, wo Platz ist */
  private drawEq(m: MasterBus): void {
    const c = this.eqCurve;
    const w = c.clientWidth;
    const hh = c.clientHeight;
    const key = JSON.stringify([m.eq, w, hh]);
    if (!w || !hh || key === this.eqKey) return;
    this.eqKey = key;
    const dpr = devicePixelRatio || 1;
    c.width = Math.round(w * dpr);
    c.height = Math.round(hh * dpr);
    const g = c.getContext('2d')!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    const freqs = Array.from({ length: Math.ceil(w) + 1 }, (_, x) => 20 * Math.pow(1000, x / w));
    const { m: rm, s: rs } = masterEqResponse(m.eq, freqs, this.host.sampleRate);
    g.strokeStyle = 'rgba(99,240,255,0.12)';
    for (const f of [50, 100, 500, 1000, 5000, 10000]) {
      const x = (Math.log10(f / 20) / 3) * w;
      g.beginPath();
      g.moveTo(x, 0);
      g.lineTo(x, hh);
      g.stroke();
    }
    for (const db of [0, 3, -3, 6, -6]) {
      const y = hh / 2 - (db / 9) * (hh / 2 - 3);
      g.strokeStyle = db ? 'rgba(99,240,255,0.07)' : 'rgba(99,240,255,0.18)';
      g.beginPath();
      g.moveTo(0, y);
      g.lineTo(w, y);
      g.stroke();
    }
    const curve = (r: Float32Array, color: string) => {
      g.strokeStyle = color;
      g.shadowColor = color;
      g.shadowBlur = 5;
      g.lineWidth = 1.6;
      g.beginPath();
      r.forEach((db, x) => {
        const y = hh / 2 - (Math.max(-9, Math.min(9, db)) / 9) * (hh / 2 - 3);
        if (x === 0) g.moveTo(x, y);
        else g.lineTo(x, y);
      });
      g.stroke();
    };
    curve(rs, '#63f0ff');
    curve(rm, '#ffb02e');
    g.shadowBlur = 0;
    const big = this.form === 'desk';
    g.font = `bold ${big ? 11 : 9}px Arial`;
    g.fillStyle = '#ffb02e';
    g.fillText('MID', 8, big ? 16 : 12);
    g.fillStyle = '#63f0ff';
    g.fillText('SIDE', big ? 40 : 32, big ? 16 : 12);
    if (big) {
      g.font = '10px Arial';
      g.fillStyle = 'rgba(99,240,255,0.45)';
      g.textAlign = 'right';
      for (const db of [6, 3, 0, -3, -6]) g.fillText(`${db > 0 ? '+' : ''}${db}`, w - 6, hh / 2 - (db / 9) * (hh / 2 - 3) - 3);
      g.textAlign = 'left';
      for (const [f, l] of [[50, '50'], [100, '100'], [500, '500'], [1000, '1k'], [5000, '5k'], [10000, '10k']] as const) g.fillText(l, (Math.log10(f / 20) / 3) * w + 3, hh - 4);
    }
  }

  // ---------- Desktop: Spektrum und Lautheitsverlauf ----------

  private drawScopes(r: LoudnessReadout): void {
    const sz = (c: HTMLCanvasElement) => {
      const dpr = devicePixelRatio || 1;
      const w = c.clientWidth;
      const hh = c.clientHeight;
      if (c.width !== Math.round(w * dpr) || c.height !== Math.round(hh * dpr)) {
        c.width = Math.round(w * dpr);
        c.height = Math.round(hh * dpr);
      }
      const g = c.getContext('2d')!;
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, w, hh);
      return { g, w, hh };
    };
    // Spektrum (Brücke) und dasselbe Spektrum gefüllt hinter der EQ-Kurve
    const mags = this.host.spectrum();
    const fx = (f: number, w: number) => (Math.log10(f / 20) / 3) * w;
    const specGrid = (g: CanvasRenderingContext2D, w: number, hh: number) => {
      g.strokeStyle = 'rgba(99,240,255,0.1)';
      g.fillStyle = 'rgba(99,240,255,0.45)';
      g.font = '10px Arial';
      g.lineWidth = 1;
      for (const [f, l] of [[50, '50'], [100, '100'], [200, '200'], [500, '500'], [1000, '1k'], [2000, '2k'], [5000, '5k'], [10000, '10k']] as const) {
        g.beginPath();
        g.moveTo(fx(f, w), 0);
        g.lineTo(fx(f, w), hh);
        g.stroke();
        g.fillText(l, fx(f, w) + 3, hh - 4);
      }
      for (let db = -12; db >= -72; db -= 12) {
        const y = (-(db + 6) / 84) * hh;
        g.beginPath();
        g.moveTo(0, y);
        g.lineTo(w, y);
        g.stroke();
      }
      g.fillStyle = 'rgba(99,240,255,0.8)';
      g.font = 'bold 10px Arial';
      g.fillText('SPECTRUM', 8, 14);
    };
    const specY = (s: Float32Array, i: number, hh: number) => {
      // Anzeige mit 4,5 dB/Oktave Neigung (wie übliche Analyser): ausgewogene Musik liegt etwa waagrecht
      const db = s[i] + SPEC_TILT * Math.log2(specFreq(i + 0.5) / 1000);
      return Math.min(hh, Math.max(0, (-(db + 6) / 84) * hh));
    };
    if (mags) {
      this.idleKey = '';
      if (this.scopeSmooth.length !== mags.length) this.scopeSmooth = mags.slice();
      const s = this.scopeSmooth;
      for (let i = 0; i < s.length; i++) s[i] = mags[i] > s[i] ? mags[i] : s[i] + (mags[i] - s[i]) * 0.15;
      {
        const { g, w, hh } = sz(this.spectrum);
        specGrid(g, w, hh);
        g.beginPath();
        for (let i = 0; i < s.length; i++) {
          const x = (i / (s.length - 1)) * w;
          if (i === 0) g.moveTo(x, specY(s, i, hh));
          else g.lineTo(x, specY(s, i, hh));
        }
        g.strokeStyle = '#63f0ff';
        g.shadowColor = '#63f0ff';
        g.shadowBlur = 4;
        g.lineWidth = 1.4;
        g.stroke();
        g.shadowBlur = 0;
        g.lineTo(w, hh);
        g.lineTo(0, hh);
        g.closePath();
        const grad = g.createLinearGradient(0, 0, 0, hh);
        grad.addColorStop(0, 'rgba(99,240,255,0.28)');
        grad.addColorStop(1, 'rgba(99,240,255,0.02)');
        g.fillStyle = grad;
        g.fill();
      }
      {
        // hinter der EQ-Kurve: ruhige, gefüllte Fläche
        const { g, w, hh } = sz(this.eqSpec);
        g.beginPath();
        g.moveTo(0, hh);
        for (let i = 0; i < s.length; i++) g.lineTo((i / (s.length - 1)) * w, specY(s, i, hh));
        g.lineTo(w, hh);
        g.closePath();
        const grad = g.createLinearGradient(0, 0, 0, hh);
        grad.addColorStop(0, 'rgba(120,140,170,0.30)');
        grad.addColorStop(1, 'rgba(120,140,170,0.04)');
        g.fillStyle = grad;
        g.fill();
      }
    } else {
      // Kein Signal: Raster und Hinweis einmal zeichnen, statt leerer Kästen
      const key = `${this.spectrum.clientWidth}x${this.spectrum.clientHeight}`;
      if (key !== this.idleKey) {
        this.idleKey = key;
        const { g, w, hh } = sz(this.spectrum);
        specGrid(g, w, hh);
        g.fillStyle = 'rgba(99,240,255,0.35)';
        g.font = 'bold 11px Arial';
        g.textAlign = 'center';
        g.fillText('KEIN SIGNAL', w / 2, hh / 2);
        g.textAlign = 'left';
        sz(this.eqSpec);
      }
    }
    // Short-Term-Verlauf der letzten 60 s (alle 200 ms ein Punkt, nur während der Wiedergabe)
    const now = performance.now();
    if (this.host.playing && now - this.histAt > 200) {
      this.histAt = now;
      this.histVals.push(r.shortTerm);
      if (this.histVals.length > 300) this.histVals.shift();
    }
    const { g, w, hh } = sz(this.history);
    const t = loudnessTarget(this.host.master.target).lufs;
    const yy = (l: number) => ((-6 - l) / 30) * hh;
    g.strokeStyle = 'rgba(109,255,178,0.09)';
    g.fillStyle = 'rgba(109,255,178,0.45)';
    g.font = '10px Arial';
    for (let l = -12; l >= -30; l -= 6) {
      g.beginPath();
      g.moveTo(0, yy(l));
      g.lineTo(w, yy(l));
      g.stroke();
      g.fillText(String(l), 6, yy(l) - 3);
    }
    for (let sec = 10; sec < 60; sec += 10) {
      const x = w - sec * (w / 60);
      g.beginPath();
      g.moveTo(x, 0);
      g.lineTo(x, hh);
      g.stroke();
    }
    g.strokeStyle = 'rgba(255,176,46,0.6)';
    g.setLineDash([4, 3]);
    g.beginPath();
    g.moveTo(0, yy(t));
    g.lineTo(w, yy(t));
    g.stroke();
    g.setLineDash([]);
    g.strokeStyle = '#6dffb2';
    g.lineWidth = 1.4;
    g.beginPath();
    const v = this.histVals;
    let started = false;
    v.forEach((l, i) => {
      if (!Number.isFinite(l)) {
        started = false;
        return;
      }
      const x = w - (v.length - 1 - i) * (w / 300);
      if (!started) g.moveTo(x, yy(l));
      else g.lineTo(x, yy(l));
      started = true;
    });
    g.stroke();
    g.font = 'bold 10px Arial';
    g.fillStyle = '#6dffb2';
    g.fillText('SHORT-TERM LUFS · 60 s', 8, 14);
    g.fillStyle = '#ffb02e';
    g.textAlign = 'right';
    g.fillText(`ZIEL ${t}`, w - 8, yy(t) - 4);
    g.textAlign = 'left';
  }
}

function findFactory(name: string): MasterPreset | undefined {
  return FACTORY_PRESETS.find((p) => p.name === name);
}

/** Text nur bei Änderung setzen: jedes Setzen kostet sonst pro Bild Stil- und Layout-Arbeit */
