// Master-Sektion in der Oberfläche: Module im Master-Kanalzug (Bus-Kompressor mit GR-Zeiger,
// FX, Breite, Mono, Limiter), Peak/RMS-LED-Ketten mit Clip-Anzeige neben dem Fader und die große
// Ansicht mit allen Reglern. Signalweg siehe master.ts.
import type { App } from '../app';
import {
  BUS_ATTACKS,
  BUS_MAKEUP,
  BUS_RATIOS,
  BUS_RELEASES,
  BUS_THRESHOLD,
  type BusComp,
  GR_SCALE,
  LIMIT_CEILING,
  LIMIT_GAIN,
  type MasterBus,
  type Range,
  WIDTH_RANGE,
  createMaster,
  formatAttack,
  formatDbSigned,
  formatRatio,
  formatRelease,
  formatWidth,
  rangeFromNorm,
  rangeToNorm,
  stepFromNorm,
  stepToNorm,
} from '../master';
import { type ElementSize, RotaryKnob, observeSize } from './controls';
import { readPeak } from '../audio/meter';

// ---------- GR-Zeigerinstrument ----------

const GR_MAX = 20;
const GR_SWEEP = 100;

/** GR in dB → Zeigerwinkel (rad). Ruhestellung rechts bei 0, Ausschlag nach links wie am Bus-Kompressor. */
function grAngle(gr: number): number {
  const f = Math.min(1, Math.max(0, gr / GR_MAX));
  return ((GR_SWEEP / 2 - f * GR_SWEEP) * Math.PI) / 180;
}

/** Zeigerinstrument für die Pegelreduktion, im Look der VU-Meter (vergilbtes Ziffernblatt). */
export class GrNeedle {
  readonly el: HTMLElement;
  private canvas: HTMLCanvasElement;
  private face: HTMLCanvasElement | null = null;
  private w = 0;
  private h = 0;
  private shown = 0;
  private drawn = -1;
  private size: ElementSize;

  constructor(private big = false) {
    this.el = document.createElement('div');
    this.el.className = `gr-needle${big ? ' gr-needle-big' : ''}`;
    this.canvas = document.createElement('canvas');
    this.size = observeSize(this.canvas);
    this.el.append(this.canvas);
  }

  private geometry() {
    const { w, h } = this;
    const cx = w / 2;
    const cy = h * 1.12;
    const r = Math.min(h * 0.9, ((w / 2) / Math.sin((GR_SWEEP / 2) * (Math.PI / 180))) * 0.9);
    return { cx, cy, r };
  }

  private ensureFace(): boolean {
    const { w, h } = this.size;
    if (!w || !h) return false;
    if (this.face && w === this.w && h === this.h) return true;
    const dpr = window.devicePixelRatio || 1;
    this.w = w;
    this.h = h;
    this.canvas.width = w * dpr;
    this.canvas.height = h * dpr;
    const f = document.createElement('canvas');
    f.width = w * dpr;
    f.height = h * dpr;
    const g = f.getContext('2d')!;
    g.scale(dpr, dpr);
    const bg = g.createRadialGradient(w / 2, h * 0.9, 4, w / 2, h * 0.6, w * 0.9);
    bg.addColorStop(0, '#fff3c4');
    bg.addColorStop(0.6, '#f1dc95');
    bg.addColorStop(1, '#c9ae62');
    g.fillStyle = bg;
    g.fillRect(0, 0, w, h);
    const { cx, cy, r } = this.geometry();
    g.beginPath();
    g.arc(cx, cy, r, grAngle(GR_MAX) - Math.PI / 2, grAngle(0) - Math.PI / 2);
    g.strokeStyle = '#222';
    g.lineWidth = 1.2;
    g.stroke();
    const fs = Math.max(6, Math.min(11, h * 0.15));
    g.font = `600 ${fs}px "Arial Narrow", Arial, sans-serif`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    for (const db of GR_SCALE) {
      const a = grAngle(db);
      const s = Math.sin(a);
      const c = Math.cos(a);
      const len = h * (this.big ? 0.07 : 0.1);
      g.beginPath();
      g.moveTo(cx + s * r, cy - c * r);
      g.lineTo(cx + s * (r + len), cy - c * (r + len));
      g.strokeStyle = '#222';
      g.stroke();
      if (this.big || db % 8 === 0 || db === 20) {
        // Zahlen innen unter dem Bogen, damit sie auch auf schmalen Instrumenten nicht abgeschnitten werden
        const lr = r - fs * 0.9;
        g.fillStyle = '#222';
        g.fillText(String(db), cx + s * lr, cy - c * lr);
      }
    }
    g.font = `700 ${fs * (this.big ? 1 : 0.95)}px Georgia, serif`;
    g.fillStyle = '#222';
    // Beschriftung seitlich, damit der Zeiger bei mittlerer GR nicht darüber liegt
    g.textAlign = 'left';
    g.fillText(this.big ? 'GR dB' : 'GR', w * 0.05, h * 0.16);
    this.face = f;
    return true;
  }

  /** Neue Pegelreduktion (dB, positiv) einspeisen; dt in s. */
  update(gr: number, dt: number): void {
    // Zeigerträgheit: schnell nach links, gemächlich zurück
    const k = 1 - Math.exp(-dt / (gr > this.shown ? 0.03 : 0.25));
    this.shown += (gr - this.shown) * k;
    if (Math.abs(this.shown - this.drawn) < 0.02 && this.face) return;
    this.draw();
  }

  private draw(): void {
    if (!this.ensureFace()) return;
    this.drawn = this.shown;
    const g = this.canvas.getContext('2d')!;
    const dpr = window.devicePixelRatio || 1;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.drawImage(this.face!, 0, 0);
    g.scale(dpr, dpr);
    const { cx, cy, r } = this.geometry();
    const a = grAngle(this.shown);
    const len = r * 1.12;
    g.strokeStyle = '#111';
    g.lineWidth = this.big ? 1.3 : 1.5;
    g.beginPath();
    g.moveTo(cx, cy);
    g.lineTo(cx + Math.sin(a) * len, cy - Math.cos(a) * len);
    g.stroke();
    g.fillStyle = '#2a2a2a';
    g.fillRect(0, this.h * 0.86, this.w, this.h * 0.14);
    const gl = g.createLinearGradient(0, 0, 0, this.h);
    gl.addColorStop(0, 'rgba(255,255,255,0.35)');
    gl.addColorStop(0.35, 'rgba(255,255,255,0.05)');
    gl.addColorStop(1, 'rgba(0,0,0,0.12)');
    g.fillStyle = gl;
    g.fillRect(0, 0, this.w, this.h);
  }
}

// ---------- Peak/RMS-LED-Ketten mit Clip-Anzeige ----------

/** LED-Stufen in dBFS, von oben nach unten */
export const PEAK_STEPS = [0, -1, -2, -3, -4, -6, -8, -10, -12, -15, -18, -21, -24, -30, -36, -42, -48];
const CLIP = 0.999;
const PEAK_HOLD = 1.5;

function ledColor(db: number, on: boolean): string {
  if (db >= -3) return on ? '#ff3b2f' : '#3a1210';
  if (db >= -10) return on ? '#ffd23d' : '#3a3010';
  return on ? '#38f05a' : '#0f3016';
}

interface MeterChannel {
  rms: number;
  peak: number;
  hold: number;
  holdTime: number;
  clip: boolean;
}

/**
 * Zwei senkrechte LED-Ketten (L/R): der Balken zeigt RMS (Lautheit), eine einzelne LED die
 * Spitze mit kurzer Haltezeit. Darüber je eine CLIP-LED, die bis zum Antippen leuchtet.
 */
export class PeakRmsMeter {
  readonly el: HTMLElement;
  private canvas: HTMLCanvasElement;
  private clipLeds: HTMLElement[];
  private data = new Float32Array(1024);
  private ch: MeterChannel[] = [0, 1].map(() => ({ rms: 0, peak: 0, hold: -100, holdTime: 0, clip: false }));
  private size: ElementSize;
  private key = '';

  constructor() {
    this.el = document.createElement('div');
    this.el.className = 'peak-meter';
    this.el.innerHTML = '<button class="clip-row" aria-label="Clip-Anzeige zurücksetzen"><i></i><i></i></button><canvas></canvas><div class="peak-legend">PK<br>RMS</div>';
    this.canvas = this.el.querySelector('canvas')!;
    this.size = observeSize(this.canvas);
    this.clipLeds = [...this.el.querySelectorAll<HTMLElement>('.clip-row i')];
    this.el.querySelector<HTMLButtonElement>('.clip-row')!.onclick = () => this.resetClip();
    this.el.title = 'Peak/RMS · CLIP antippen zum Zurücksetzen';
  }

  resetClip(): void {
    for (const c of this.ch) c.clip = false;
    this.clipLeds.forEach((l) => l.classList.remove('on'));
  }

  update(analysers: readonly AnalyserNode[], dt: number): void {
    analysers.forEach((a, i) => {
      const c = this.ch[i];
      a.getFloatTimeDomainData(this.data);
      let sum = 0;
      let peak = 0;
      for (let j = 0; j < this.data.length; j++) {
        const v = this.data[j];
        sum += v * v;
        const x = Math.abs(v);
        if (x > peak) peak = x;
      }
      // RMS mit ~300 ms Integrationszeit, Spitze sofort
      const rms = Math.sqrt(sum / this.data.length);
      // Spitze und Clip-LED: alles seit dem letzten Bild, auch bei niedriger Bildrate
      peak = Math.max(peak, readPeak(a));
      c.rms += (rms - c.rms) * (1 - Math.exp(-dt / 0.3));
      c.peak = peak;
      const pdb = peak > 0 ? 20 * Math.log10(peak) : -100;
      c.holdTime -= dt;
      if (pdb >= c.hold || c.holdTime <= 0) {
        c.hold = pdb;
        c.holdTime = PEAK_HOLD;
      }
      if (peak >= CLIP && !c.clip) {
        c.clip = true;
        this.clipLeds[i].classList.add('on');
      }
    });
    this.draw();
  }

  /** Index der höchsten leuchtenden LED (0 = oben), -1 = keine */
  private static level(db: number): number {
    return PEAK_STEPS.findIndex((s) => db >= s - 0.5);
  }

  private draw(): void {
    const { w, h } = this.size;
    if (!w || !h) return;
    const rmsIdx = this.ch.map((c) => PeakRmsMeter.level(c.rms > 0 ? 20 * Math.log10(c.rms) : -100));
    const holdIdx = this.ch.map((c) => PeakRmsMeter.level(c.hold));
    const key = `${w}x${h}:${rmsIdx}:${holdIdx}`;
    if (key === this.key) return;
    this.key = key;
    const dpr = window.devicePixelRatio || 1;
    if (this.canvas.width !== Math.round(w * dpr) || this.canvas.height !== Math.round(h * dpr)) {
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
    }
    const g = this.canvas.getContext('2d')!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = '#050505';
    g.fillRect(0, 0, w, h);
    const n = PEAK_STEPS.length;
    const pitch = h / n;
    const gap = Math.max(1, Math.min(2, pitch * 0.25));
    const colW = (w - 3) / 2;
    for (let c = 0; c < 2; c++) {
      const x = 1 + c * (colW + 1);
      for (let i = 0; i < n; i++) {
        // RMS-Balken von unten bis zum Pegel, Spitze als einzelne LED
        const on = (rmsIdx[c] >= 0 && i >= rmsIdx[c]) || i === holdIdx[c];
        g.fillStyle = ledColor(PEAK_STEPS[i], on);
        g.fillRect(x, i * pitch + gap / 2, colW, pitch - gap);
      }
    }
  }
}

// ---------- Module im Master-Kanalzug ----------

/** Taste für eine Master-Stufe mit LED, Namen und Wertanzeige */
function moduleButton(cls: string, label: string, aria: string): { el: HTMLButtonElement; led: HTMLElement; value: HTMLElement } {
  const el = document.createElement('button');
  el.className = `mb-mod ${cls}`;
  el.setAttribute('aria-label', aria);
  el.innerHTML = `<span class="mb-head"><i class="led led-green"></i><span>${label}</span><b></b></span>`;
  return { el, led: el.querySelector('.led')!, value: el.querySelector('b')! };
}

export class MasterModules {
  readonly comp: HTMLButtonElement;
  readonly width: HTMLButtonElement;
  readonly limit: HTMLButtonElement;
  readonly mono: HTMLButtonElement;
  readonly needle = new GrNeedle();
  private compLed: HTMLElement;
  private compVal: HTMLElement;
  private widthLed: HTMLElement;
  private widthVal: HTMLElement;
  private limitLed: HTMLElement;
  private limitVal: HTMLElement;
  private limitGr: HTMLElement;
  private key = '';

  constructor(open: () => void, toggleMono: () => void) {
    const c = moduleButton('mb-comp', 'BUS COMP', 'Bus-Kompressor öffnen');
    this.comp = c.el;
    this.compLed = c.led;
    this.compVal = c.value;
    this.comp.append(this.needle.el);
    const w = moduleButton('mb-width', 'WIDTH', 'Stereobreite öffnen');
    this.width = w.el;
    this.widthLed = w.led;
    this.widthVal = w.value;
    const l = moduleButton('mb-limit', 'LIMIT', 'Limiter öffnen');
    this.limit = l.el;
    this.limitLed = l.led;
    this.limitVal = l.value;
    this.limitGr = document.createElement('i');
    this.limitGr.className = 'led led-red mb-gr';
    this.limitGr.title = 'Limiter greift';
    l.el.querySelector('.mb-head')!.append(this.limitGr);
    for (const b of [this.comp, this.width, this.limit]) b.onclick = open;
    this.mono = document.createElement('button');
    this.mono.className = 'hw-btn btn-mono';
    this.mono.innerHTML = '<span>MONO</span>';
    this.mono.title = 'Mono abhören (nur Lautsprecher, nicht im Export)';
    this.mono.onclick = toggleMono;
  }

  update(m: MasterBus, mono: boolean): void {
    const key = JSON.stringify([m.comp, m.width, m.limiter, mono]);
    if (key === this.key) return;
    this.key = key;
    this.compLed.classList.toggle('on', m.comp.on);
    this.comp.classList.toggle('mb-out', !m.comp.on);
    this.compVal.textContent = formatRatio(m.comp.ratio);
    this.widthLed.classList.toggle('on', m.width.on);
    this.width.classList.toggle('mb-out', !m.width.on);
    this.widthVal.textContent = formatWidth(m.width.amount).replace(' ', '');
    this.limitLed.classList.toggle('on', m.limiter.on);
    this.limit.classList.toggle('mb-out', !m.limiter.on);
    this.limitVal.textContent = m.limiter.ceiling.toFixed(1);
    this.mono.classList.toggle('on', mono);
  }

  meter(compGr: number, limitGr: number, dt: number): void {
    this.needle.update(compGr, dt);
    this.limitGr.classList.toggle('on', limitGr > 0.3);
  }
}

// ---------- Große Ansicht der Master-Sektion ----------

type Section = 'comp' | 'width' | 'limiter';

interface Ctrl {
  name: string;
  knob: RotaryKnob;
  value: HTMLElement;
  /** Wert aus dem Modell → Knopfstellung und Anzeige */
  read: (m: MasterBus) => { norm: number; text: string };
  /** Knopfstellung → Modell */
  write: (m: MasterBus, n: number) => void;
}

function stepped(options: readonly number[], get: (c: BusComp) => number, set: (c: BusComp, v: number) => void, fmt: (v: number) => string) {
  return {
    read: (m: MasterBus) => {
      const i = Math.max(0, options.indexOf(get(m.comp)));
      return { norm: stepToNorm(i, options.length), text: fmt(options[i]) };
    },
    write: (m: MasterBus, n: number) => set(m.comp, options[stepFromNorm(n, options.length)]),
  };
}

function ranged(r: Range, get: (m: MasterBus) => number, set: (m: MasterBus, v: number) => void, fmt: (v: number) => string, digits = 1) {
  return {
    read: (m: MasterBus) => ({ norm: rangeToNorm(r, get(m)), text: fmt(get(m)) }),
    write: (m: MasterBus, n: number) => set(m, rangeFromNorm(r, n, digits)),
  };
}

export class MasterPanel {
  readonly el: HTMLElement;
  private open_ = false;
  private ctrls: Ctrl[] = [];
  private touched: Ctrl | null = null;
  private readout: HTMLElement;
  private inBtns: Record<Section, HTMLButtonElement>;
  private monoBtn: HTMLButtonElement;
  private fxBtn: HTMLButtonElement;
  private needle = new GrNeedle(true);
  private limitLeds: HTMLElement[];
  /** Öffnet das FX-Rack der Summe */
  onFx: () => void = () => {};

  constructor(private app: App) {
    this.el = document.createElement('div');
    this.el.className = 'eq-backdrop master-backdrop hidden';
    this.el.innerHTML = `
      <div class="eq-panel master-panel" role="dialog" aria-label="Master-Sektion">
        <div class="eq-head">
          <div class="eq-name"><span class="eq-color" style="background:#ddd"></span><b>MASTER</b></div>
          <div class="eq-model">MASTER SECTION</div>
          <div class="lcd master-readout"></div>
          <button class="eq-close" aria-label="Schließen">✕</button>
        </div>
        <div class="master-flow">
          <section class="eq-band ms-sec ms-comp" style="--band:#45484d">
            <div class="eq-band-label">BUS COMPRESSOR</div>
            <div class="ms-comp-body"><div class="ms-needle"></div><div class="ms-knobs"></div></div>
            <button class="hw-btn btn-eqin ms-in" data-sec="comp"><span>IN</span></button>
          </section>
          <div class="ms-arrow">›</div>
          <button class="ms-fx" aria-label="FX-Rack der Summe öffnen"><i class="led led-amber"></i><span>FX<br>RACK</span><b></b></button>
          <div class="ms-arrow">›</div>
          <section class="eq-band ms-sec ms-width" style="--band:#4a6a8a">
            <div class="eq-band-label">STEREO</div>
            <div class="ms-knobs"></div>
            <button class="hw-btn btn-eqin ms-in" data-sec="width"><span>IN</span></button>
            <button class="hw-btn btn-mono ms-mono"><span>MONO</span></button>
          </section>
          <div class="ms-arrow">›</div>
          <section class="eq-band ms-sec ms-limit" style="--band:#8a2a24">
            <div class="eq-band-label">LIMITER</div>
            <div class="ms-limit-body"><div class="ms-knobs"></div><div class="gr-meter ms-limit-gr"></div></div>
            <button class="hw-btn btn-eqin ms-in" data-sec="limiter"><span>IN</span></button>
          </section>
        </div>
      </div>`;
    this.readout = this.el.querySelector('.master-readout')!;
    this.el.querySelector('.ms-needle')!.append(this.needle.el);
    this.inBtns = Object.fromEntries(
      [...this.el.querySelectorAll<HTMLButtonElement>('.ms-in')].map((b) => [b.dataset.sec, b]),
    ) as Record<Section, HTMLButtonElement>;
    for (const sec of ['comp', 'width', 'limiter'] as Section[]) {
      this.inBtns[sec].onclick = () => this.edit((m) => (m[sec].on = !m[sec].on));
    }
    this.monoBtn = this.el.querySelector('.ms-mono')!;
    this.monoBtn.title = 'Mono abhören (nur Lautsprecher, nicht im Export)';
    this.monoBtn.onclick = () => this.app.toggleMono();
    this.fxBtn = this.el.querySelector('.ms-fx')!;
    this.fxBtn.onclick = () => this.onFx();
    const limitGr = this.el.querySelector('.ms-limit-gr')!;
    this.limitLeds = [1, 2, 3, 6, 9, 12].map((db) => {
      const i = document.createElement('i');
      i.className = db >= 6 ? 'red' : 'yellow';
      i.dataset.db = String(db);
      limitGr.append(i);
      return i;
    });
    this.el.addEventListener('pointerdown', (e) => {
      if (e.target === this.el) this.close();
    });
    this.el.querySelector<HTMLButtonElement>('.eq-close')!.onclick = () => this.close();

    const [compKnobs, widthKnobs, limitKnobs] = [...this.el.querySelectorAll<HTMLElement>('.ms-knobs')];
    const add = (parent: HTMLElement, name: string, label: string, color: string, def: number, io: Pick<Ctrl, 'read' | 'write'>, opts: { size?: 'sm'; ends?: [string, string] } = {}) => {
      const knob = new RotaryKnob({ label, color, size: opts.size, def, ends: opts.ends });
      const wrap = document.createElement('div');
      wrap.className = 'eq-knob';
      const value = document.createElement('div');
      value.className = 'eq-value';
      wrap.append(knob.el, value);
      parent.append(wrap);
      const c: Ctrl = { name, knob, value, ...io };
      knob.onChange = (n) => this.edit((m) => c.write(m, n));
      knob.onTouch = (active) => {
        this.touched = active ? c : null;
        this.render();
      };
      this.ctrls.push(c);
    };
    const d = createMaster();
    add(compKnobs, 'THRESHOLD', 'THRESH', '#d9d9d4', rangeToNorm(BUS_THRESHOLD, d.comp.threshold),
      ranged(BUS_THRESHOLD, (m) => m.comp.threshold, (m, v) => (m.comp.threshold = v), (v) => `${v.toFixed(1)} dB`));
    add(compKnobs, 'RATIO', 'RATIO', '#45484d', stepToNorm(BUS_RATIOS.indexOf(d.comp.ratio), BUS_RATIOS.length),
      stepped(BUS_RATIOS, (c) => c.ratio, (c, v) => (c.ratio = v), formatRatio), { size: 'sm' });
    add(compKnobs, 'ATTACK', 'ATTACK', '#4a3a30', stepToNorm(BUS_ATTACKS.indexOf(d.comp.attack), BUS_ATTACKS.length),
      stepped(BUS_ATTACKS, (c) => c.attack, (c, v) => (c.attack = v), formatAttack), { size: 'sm' });
    add(compKnobs, 'RELEASE', 'RELEASE', '#4a3a30', stepToNorm(BUS_RELEASES.indexOf(d.comp.release), BUS_RELEASES.length),
      stepped(BUS_RELEASES, (c) => c.release, (c, v) => (c.release = v), formatRelease), { size: 'sm' });
    add(compKnobs, 'MAKE-UP', 'MAKE-UP', '#c8302a', rangeToNorm(BUS_MAKEUP, d.comp.makeup),
      ranged(BUS_MAKEUP, (m) => m.comp.makeup, (m, v) => (m.comp.makeup = v), formatDbSigned), { size: 'sm' });
    add(widthKnobs, 'WIDTH', 'WIDTH', '#d9d9d4', rangeToNorm(WIDTH_RANGE, d.width.amount),
      ranged(WIDTH_RANGE, (m) => m.width.amount, (m, v) => (m.width.amount = v), formatWidth, 0));
    add(limitKnobs, 'GAIN', 'GAIN', '#c8302a', rangeToNorm(LIMIT_GAIN, d.limiter.gain),
      ranged(LIMIT_GAIN, (m) => m.limiter.gain, (m, v) => (m.limiter.gain = v), formatDbSigned), { size: 'sm' });
    add(limitKnobs, 'CEILING', 'CEILING', '#d9d9d4', rangeToNorm(LIMIT_CEILING, d.limiter.ceiling),
      ranged(LIMIT_CEILING, (m) => m.limiter.ceiling, (m, v) => (m.limiter.ceiling = v), (v) => `${v.toFixed(1)} dBFS`), { size: 'sm' });
  }

  get isOpen(): boolean {
    return this.open_;
  }

  open(): void {
    this.open_ = true;
    this.el.classList.remove('hidden');
    this.render();
  }

  close(): void {
    this.open_ = false;
    this.el.classList.add('hidden');
  }

  private edit(fn: (m: MasterBus) => void): void {
    fn(this.app.project.master);
    this.app.changed();
  }

  render(): void {
    if (!this.open_) return;
    const m = this.app.project.master;
    for (const c of this.ctrls) {
      const { norm, text } = c.read(m);
      if (c !== this.touched) c.knob.set(norm);
      c.value.textContent = text;
    }
    for (const sec of ['comp', 'width', 'limiter'] as Section[]) {
      this.inBtns[sec].classList.toggle('on', m[sec].on);
      this.el.querySelector(`.ms-${sec === 'limiter' ? 'limit' : sec}`)!.classList.toggle('ms-out', !m[sec].on);
    }
    this.monoBtn.classList.toggle('on', this.app.engine.mono);
    const fxOn = m.fx.filter((u) => u.on).length;
    this.fxBtn.querySelector('.led')!.classList.toggle('on', fxOn > 0);
    this.fxBtn.querySelector('b')!.textContent = m.fx.length ? String(m.fx.length) : '';
    if (this.touched) {
      this.readout.textContent = `${this.touched.name} ${this.touched.read(m).text}`;
    } else {
      const parts = [m.comp.on && 'COMP', m.fx.length > 0 && `FX ${fxOn}/${m.fx.length}`, m.width.on && 'WIDTH', m.limiter.on && 'LIMIT'].filter(Boolean);
      this.readout.textContent = parts.length ? `IN: ${parts.join(' · ')}` : 'ALLE STUFEN AUS';
    }
  }

  tick(dt: number): void {
    if (!this.open_) return;
    const bus = this.app.engine.bus;
    this.needle.update(bus.compGr, dt);
    const lim = bus.limitGr;
    [1, 2, 3, 6, 9, 12].forEach((db, i) => this.limitLeds[i].classList.toggle('on', lim >= db - 0.25));
  }
}
