// Master-Sektion in der Oberfläche: Module im Master-Kanalzug (Bus-Kompressor mit GR-Zeiger,
// FX, Breite, Mono, Limiter), Peak/RMS-LED-Ketten mit Clip-Anzeige neben dem Fader. Die große
// Ansicht mit allen Reglern ist die Mastering-Konsole (console.ts). Signalweg siehe master.ts.
import { GR_SCALE, type MasterBus, formatRatio, formatWidth } from '../master';
import { type ElementSize, observeSize } from './controls';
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
    const fs = Math.max(6, Math.min(this.big ? 15 : 11, h * 0.15));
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
    // Neu zeichnen auch nach Größenänderung (z. B. wenn die Nadel in ein anderes Modul umzieht)
    if (Math.abs(this.shown - this.drawn) < 0.02 && this.face && this.size.w === this.w && this.size.h === this.h) return;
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
