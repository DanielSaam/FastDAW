// Hardware-artige Bedienelemente: Langhub-Fader, Drehregler, analoges VU-Meter.
// Alles touch-tauglich über Pointer Events (Finger, Maus, Stift).

// ---------- Fader-Kennlinie (Position 0…1 ↔ dB), angelehnt an klassische Konsolen ----------

const FADER_TABLE: [number, number][] = [
  [0, -Infinity],
  [0.04, -70],
  [0.1, -50],
  [0.18, -40],
  [0.3, -30],
  [0.42, -20],
  [0.55, -10],
  [0.63, -5],
  [0.75, 0],
  [0.87, 6],
  [1, 12],
];

export function faderPosToDb(pos: number): number {
  if (pos <= 0) return -Infinity;
  for (let i = 1; i < FADER_TABLE.length; i++) {
    const [p1, d1] = FADER_TABLE[i];
    if (pos <= p1) {
      const [p0, d0] = FADER_TABLE[i - 1];
      if (d0 === -Infinity) return -70 - (1 - pos / p1) * 60;
      return d0 + ((pos - p0) / (p1 - p0)) * (d1 - d0);
    }
  }
  return 12;
}

export function faderDbToPos(db: number): number {
  // Unterer Bereich reicht bis -130 dB (siehe faderPosToDb); -999 ist der gespeicherte Wert für -∞
  if (db <= -130) return 0;
  for (let i = 1; i < FADER_TABLE.length; i++) {
    const [p1, d1] = FADER_TABLE[i];
    if (db <= d1) {
      const [p0, d0] = FADER_TABLE[i - 1];
      if (d0 === -Infinity) return Math.max(0, p1 * (1 - (-70 - db) / 60));
      return p0 + ((db - d0) / (d1 - d0)) * (p1 - p0);
    }
  }
  return 1;
}

export function formatDb(db: number): string {
  if (db <= -100 || db === -Infinity) return '-∞';
  const v = Math.round(db * 10) / 10;
  return (v > 0 ? '+' : '') + v.toFixed(1);
}

/** Wichtigste Skalenwerte zuerst: 0 dB, Endpunkte, dann die Zwischenwerte. */
const MARK_PRIORITY = [0, -Infinity, 12, -10, -30, 6, -20, -5, -40, -50];
/** Mindestabstand zweier Beschriftungen in px (Zeilenhöhe der Skala) */
const MARK_MIN_GAP = 11;

/** Welche Skalenwerte bei gegebener Skalenhöhe (px) ohne Überlappung Platz haben. */
export function visibleFaderMarks(dbs: number[], height: number): Set<number> {
  const order = [...dbs].sort((a, b) => {
    const pa = MARK_PRIORITY.indexOf(a);
    const pb = MARK_PRIORITY.indexOf(b);
    return (pa < 0 ? 99 : pa) - (pb < 0 ? 99 : pb);
  });
  const shown: number[] = [];
  const out = new Set<number>();
  for (const db of order) {
    const y = faderDbToPos(db) * height;
    if (shown.every((s) => Math.abs(s - y) >= MARK_MIN_GAP)) {
      shown.push(y);
      out.add(db);
    }
  }
  return out;
}

/** Doppeltipp-Erkennung, die auch auf Touch zuverlässig funktioniert. */
function onDoubleTap(el: HTMLElement, fn: () => void): void {
  let last = 0;
  el.addEventListener('pointerup', () => {
    const now = performance.now();
    if (now - last < 300) fn();
    last = now;
  });
}

// ---------- Fader ----------

export class Fader {
  readonly el: HTMLElement;
  private cap: HTMLElement;
  private pos = 0.75;
  onChange: (db: number) => void = () => {};

  constructor(opts: { master?: boolean } = {}) {
    this.el = document.createElement('div');
    this.el.className = 'fader' + (opts.master ? ' fader-master' : '');
    const marks: [string, number][] = [
      ['+12', 12], ['+6', 6], ['0', 0], ['5', -5], ['10', -10], ['20', -20], ['30', -30], ['40', -40], ['50', -50], ['∞', -Infinity],
    ];
    const scale = document.createElement('div');
    scale.className = 'fader-scale';
    const markEls: { el: HTMLElement; db: number }[] = [];
    for (const [label, db] of marks) {
      const m = document.createElement('div');
      m.className = 'fader-mark' + (db === 0 ? ' zero' : '') + ([-5, -40, -50].includes(db) ? ' minor' : '');
      m.style.bottom = `${faderDbToPos(db) * 100}%`;
      m.innerHTML = `<span>${label}</span>`;
      scale.appendChild(m);
      markEls.push({ el: m, db });
    }
    // Kurzer Fader (Handy quer): Beschriftungen ausdünnen, damit sich nichts überlappt
    if (typeof ResizeObserver !== 'undefined') {
      new ResizeObserver(() => {
        const visible = visibleFaderMarks(markEls.map((m) => m.db), scale.clientHeight);
        for (const m of markEls) m.el.classList.toggle('crowded', !visible.has(m.db));
      }).observe(scale);
    }
    const slot = document.createElement('div');
    slot.className = 'fader-slot';
    this.cap = document.createElement('div');
    this.cap.className = 'fader-cap';
    this.cap.innerHTML = '<i></i>';
    const travel = document.createElement('div');
    travel.className = 'fader-travel';
    travel.append(slot, this.cap);
    this.el.append(scale, travel);

    // Relatives Ziehen wie bei einem echten Fader: der Cap springt nicht zum Finger
    let startY = 0;
    let startPos = 0;
    let fine = false;
    travel.addEventListener('pointerdown', (e) => {
      travel.setPointerCapture(e.pointerId);
      startY = e.clientY;
      startPos = this.pos;
      fine = e.shiftKey;
      this.cap.classList.add('touched');
    });
    travel.addEventListener('pointermove', (e) => {
      if (!travel.hasPointerCapture(e.pointerId)) return;
      const h = travel.clientHeight - this.cap.offsetHeight;
      const d = ((startY - e.clientY) / h) * (fine ? 0.25 : 1);
      this.setPos(Math.min(1, Math.max(0, startPos + d)), true);
    });
    const end = (e: PointerEvent) => {
      if (travel.hasPointerCapture(e.pointerId)) travel.releasePointerCapture(e.pointerId);
      this.cap.classList.remove('touched');
    };
    travel.addEventListener('pointerup', end);
    travel.addEventListener('pointercancel', end);
    onDoubleTap(travel, () => this.setPos(faderDbToPos(0), true));
  }

  setDb(db: number): void {
    this.setPos(faderDbToPos(db), false);
  }

  private setPos(pos: number, emit: boolean): void {
    this.pos = pos;
    this.cap.style.bottom = `calc(${pos} * (100% - var(--cap-h)))`;
    if (emit) this.onChange(faderPosToDb(pos));
  }
}

// ---------- Drehregler ----------

export class Knob {
  readonly el: HTMLElement;
  private cap: HTMLElement;
  private value = 0;
  onChange: (v: number) => void = () => {};

  /** Wert -1…+1, Mittelstellung 0 (für Pan) */
  constructor(label: string) {
    this.el = document.createElement('div');
    this.el.className = 'knob';
    const ticks = Array.from({ length: 11 }, (_, i) => {
      const a = (-135 + i * 27) * (Math.PI / 180);
      const r1 = 21, r2 = i % 5 === 0 ? 25 : 23.5;
      return `<line x1="${26 + Math.sin(a) * r1}" y1="${26 - Math.cos(a) * r1}" x2="${26 + Math.sin(a) * r2}" y2="${26 - Math.cos(a) * r2}"/>`;
    }).join('');
    this.el.innerHTML = `
      <svg class="knob-ticks" viewBox="0 0 52 52">${ticks}</svg>
      <div class="knob-skirt"><div class="knob-cap"><i></i></div></div>
      <div class="knob-legend"><span>L</span><b>${label}</b><span>R</span></div>`;
    this.cap = this.el.querySelector('.knob-skirt')!;

    let startY = 0;
    let startX = 0;
    let startV = 0;
    const area = this.cap;
    area.addEventListener('pointerdown', (e) => {
      area.setPointerCapture(e.pointerId);
      startY = e.clientY;
      startX = e.clientX;
      startV = this.value;
    });
    area.addEventListener('pointermove', (e) => {
      if (!area.hasPointerCapture(e.pointerId)) return;
      // vertikal oder horizontal ziehen, beides geht
      const d = (startY - e.clientY + (e.clientX - startX)) / 120;
      let v = Math.min(1, Math.max(-1, startV + d));
      if (Math.abs(v) < 0.04) v = 0; // Mittenrastung
      this.set(v, true);
    });
    area.addEventListener('pointerup', (e) => area.releasePointerCapture(e.pointerId));
    onDoubleTap(area, () => this.set(0, true));
  }

  set(v: number, emit = false): void {
    this.value = v;
    this.cap.style.transform = `rotate(${v * 135}deg)`;
    if (emit) this.onChange(v);
  }
}

export function formatPan(v: number): string {
  const n = Math.round(Math.abs(v) * 100);
  if (n === 0) return '<C>';
  return v < 0 ? `<${n}` : `${n}>`;
}

// ---------- Analoges VU-Meter ----------

const VU_MIN = -20;
const VU_MAX = 3;
const VU_SWEEP = 100; // Grad
/** 0 VU entspricht -18 dBFS RMS (übliche Studio-Kalibrierung) */
const VU_REF_DBFS = -18;

function vuToAngle(vu: number): number {
  // Die echte VU-Skala ist linear in Spannung (Prozent), nicht in dB
  const frac = Math.pow(10, Math.max(VU_MIN - 5, vu) / 20) / Math.pow(10, VU_MAX / 20);
  const minFrac = Math.pow(10, VU_MIN / 20) / Math.pow(10, VU_MAX / 20);
  const f = (frac - minFrac) / (1 - minFrac);
  return (-VU_SWEEP / 2 + f * VU_SWEEP) * (Math.PI / 180);
}

export class VuMeter {
  readonly el: HTMLElement;
  private canvas: HTMLCanvasElement;
  private face: HTMLCanvasElement | null = null;
  private needle = VU_MIN - 5; // aktuelle Zeigerstellung in VU
  private peakLed: HTMLElement;
  private peakHold = 0;
  private data = new Float32Array(1024);
  private w = 0;
  private h = 0;
  private radius = 0;

  constructor(label = 'VU') {
    this.el = document.createElement('div');
    this.el.className = 'vu';
    this.canvas = document.createElement('canvas');
    this.peakLed = document.createElement('div');
    this.peakLed.className = 'led peak-led';
    this.peakLed.title = 'Peak';
    this.el.append(this.canvas, this.peakLed);
    this.el.dataset.label = label;
  }

  private ensureFace(): boolean {
    const dpr = window.devicePixelRatio || 1;
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    if (!w || !h) return false;
    if (this.face && w === this.w && h === this.h) return true;
    this.w = w;
    this.h = h;
    this.canvas.width = w * dpr;
    this.canvas.height = h * dpr;
    const f = document.createElement('canvas');
    f.width = w * dpr;
    f.height = h * dpr;
    const g = f.getContext('2d')!;
    g.scale(dpr, dpr);
    // Hintergrund: leicht vergilbtes, beleuchtetes Ziffernblatt
    const bg = g.createRadialGradient(w / 2, h * 0.9, 4, w / 2, h * 0.6, w * 0.9);
    bg.addColorStop(0, '#fff3c4');
    bg.addColorStop(0.6, '#f1dc95');
    bg.addColorStop(1, '#c9ae62');
    g.fillStyle = bg;
    g.fillRect(0, 0, w, h);
    const cx = w / 2;
    const cy = h * 1.12;
    const fs = Math.max(6, h * 0.12);
    // Radius so wählen, dass Skala und Beschriftung auch auf breiten Metern ins Fenster passen
    const r = Math.min(h * 0.86, (w / 2 - fs * 1.4) / Math.sin((VU_SWEEP / 2) * (Math.PI / 180)) - h * 0.17);
    this.radius = r;
    // Skalenbogen: schwarz bis 0, rot ab 0
    const arc = (from: number, to: number, color: string, width: number) => {
      g.beginPath();
      g.arc(cx, cy, r, vuToAngle(from) - Math.PI / 2, vuToAngle(to) - Math.PI / 2);
      g.strokeStyle = color;
      g.lineWidth = width;
      g.stroke();
    };
    arc(VU_MIN, 0, '#222', 1.2);
    arc(0, VU_MAX, '#c8201b', 3.2);
    const ticks = [-20, -10, -7, -5, -3, -2, -1, 0, 1, 2, 3];
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.font = `600 ${fs}px "Arial Narrow", Arial, sans-serif`;
    for (const t of ticks) {
      const a = vuToAngle(t);
      const s = Math.sin(a);
      const c = Math.cos(a);
      g.beginPath();
      g.moveTo(cx + s * r, cy - c * r);
      g.lineTo(cx + s * (r + h * 0.08), cy - c * (r + h * 0.08));
      g.strokeStyle = t > 0 ? '#c8201b' : '#222';
      g.lineWidth = 1.2;
      g.stroke();
      if (w > 60 || [-20, -10, -5, 0, 3].includes(t)) {
        g.fillStyle = t >= 0 ? '#c8201b' : '#222';
        const lr = r + h * 0.17;
        g.fillText(t > 0 ? `+${t}` : `${Math.abs(t)}`, cx + s * lr, cy - c * lr);
      }
    }
    g.fillStyle = '#222';
    g.font = `700 ${fs * 1.3}px Georgia, serif`;
    g.fillText(this.el.dataset.label ?? 'VU', cx, h * 0.62);
    // Minus/Plus-Zeichen an den Enden
    g.font = `700 ${fs}px Arial`;
    g.fillText('–', w * 0.09, h * 0.2);
    g.fillStyle = '#c8201b';
    g.fillText('+', w * 0.91, h * 0.2);
    this.face = f;
    return true;
  }

  /** Neue Messung einspeisen und zeichnen. dt in s. */
  update(analyser: AnalyserNode | null, dt: number): void {
    let vu = VU_MIN - 5;
    let peak = 0;
    if (analyser) {
      analyser.getFloatTimeDomainData(this.data);
      let sum = 0;
      for (let i = 0; i < this.data.length; i++) {
        const v = this.data[i];
        sum += v * v;
        const a = Math.abs(v);
        if (a > peak) peak = a;
      }
      const rms = Math.sqrt(sum / this.data.length);
      vu = rms > 0 ? 20 * Math.log10(rms) - VU_REF_DBFS : VU_MIN - 5;
    }
    // VU-Ballistik: ~300 ms Integrationszeit, auf den Zeigerwinkel angewendet
    const target = vuToAngle(Math.min(VU_MAX + 1, vu));
    const cur = vuToAngle(this.needle);
    const k = 1 - Math.exp(-dt / 0.065);
    const ang = cur + (target - cur) * k;
    this.needle = this.angleToVu(ang);
    // Peak-LED: leuchtet bei > -1 dBFS und hält kurz nach
    if (peak > 0.89) this.peakHold = 0.6;
    else this.peakHold = Math.max(0, this.peakHold - dt);
    this.peakLed.classList.toggle('on', this.peakHold > 0);
    this.draw(ang);
  }

  private angleToVu(ang: number): number {
    const minFrac = Math.pow(10, VU_MIN / 20) / Math.pow(10, VU_MAX / 20);
    const f = (ang * (180 / Math.PI) + VU_SWEEP / 2) / VU_SWEEP;
    const frac = minFrac + f * (1 - minFrac);
    return frac <= 0 ? VU_MIN - 5 : 20 * Math.log10(frac * Math.pow(10, VU_MAX / 20));
  }

  private draw(ang: number): void {
    if (!this.ensureFace()) return;
    const g = this.canvas.getContext('2d')!;
    const dpr = window.devicePixelRatio || 1;
    const w = this.w;
    const h = this.h;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.drawImage(this.face!, 0, 0);
    g.scale(dpr, dpr);
    const cx = w / 2;
    const cy = h * 1.12;
    const len = this.radius * 1.16;
    // Zeiger mit leichtem Schatten
    const x = cx + Math.sin(ang) * len;
    const y = cy - Math.cos(ang) * len;
    g.strokeStyle = 'rgba(0,0,0,0.18)';
    g.lineWidth = 2;
    g.beginPath();
    g.moveTo(cx + 2, cy);
    g.lineTo(x + 2, y + 1);
    g.stroke();
    g.strokeStyle = '#111';
    g.lineWidth = 1.1;
    g.beginPath();
    g.moveTo(cx, cy);
    g.lineTo(x, y);
    g.stroke();
    // Abdeckung des Zeigerlagers
    g.fillStyle = '#2a2a2a';
    g.fillRect(0, h * 0.86, w, h * 0.14);
    // Glasreflexion
    const gl = g.createLinearGradient(0, 0, 0, h);
    gl.addColorStop(0, 'rgba(255,255,255,0.35)');
    gl.addColorStop(0.35, 'rgba(255,255,255,0.05)');
    gl.addColorStop(1, 'rgba(0,0,0,0.12)');
    g.fillStyle = gl;
    g.fillRect(0, 0, w, h);
  }
}

// ---------- Kleine LED-Kette für die Spurköpfe im Edit-Fenster ----------

export class LedMeter {
  readonly el: HTMLElement;
  private leds: HTMLElement[] = [];
  private data = new Float32Array(512);
  private level = 0;
  private static readonly STEPS = [-42, -36, -30, -24, -18, -12, -9, -6, -3, -1];

  constructor() {
    this.el = document.createElement('div');
    this.el.className = 'led-meter';
    for (const db of LedMeter.STEPS) {
      const l = document.createElement('i');
      l.className = db >= -3 ? 'red' : db >= -12 ? 'yellow' : 'green';
      this.leds.push(l);
      this.el.prepend(l);
    }
  }

  update(analyser: AnalyserNode | null, dt: number): void {
    let peak = 0;
    if (analyser) {
      analyser.getFloatTimeDomainData(this.data);
      for (const v of this.data) peak = Math.max(peak, Math.abs(v));
    }
    // schneller Anstieg, langsamer Abfall wie ein PPM
    this.level = peak > this.level ? peak : this.level * Math.exp(-dt / 0.35);
    const db = this.level > 0 ? 20 * Math.log10(this.level) : -100;
    LedMeter.STEPS.forEach((s, i) => this.leds[i].classList.toggle('on', db >= s));
  }
}

// ---------- EQ-Drehregler mit farbiger Kappe ----------

export interface RotaryOptions {
  label: string;
  /** Kappenfarbe (Farbcode des Bandes) */
  color: string;
  size?: 'lg' | 'sm';
  /** Startwert (0…1) für Doppeltipp */
  def: number;
  /** Mittenrastung bei 0.5 (Gain-Regler) */
  detent?: boolean;
  /** Beschriftung links/rechts unter dem Knopf */
  ends?: [string, string];
}

/**
 * Drehregler mit normiertem Wert 0…1. Die Umrechnung in Hz/dB/Q macht der Aufrufer, damit
 * derselbe Knopf für lineare und logarithmische Regelwege taugt.
 */
export class RotaryKnob {
  readonly el: HTMLElement;
  private cap: HTMLElement;
  private value = 0;
  onChange: (n: number) => void = () => {};
  /** Wird beim Anfassen/Loslassen gerufen, z. B. um den Wert groß anzuzeigen */
  onTouch: (active: boolean) => void = () => {};

  constructor(opts: RotaryOptions) {
    this.el = document.createElement('div');
    this.el.className = `rotary rotary-${opts.size ?? 'lg'}`;
    this.el.style.setProperty('--cap', opts.color);
    const ticks = Array.from({ length: 11 }, (_, i) => {
      const a = (-135 + i * 27) * (Math.PI / 180);
      const r1 = 21, r2 = i % 5 === 0 ? 25 : 23.5;
      return `<line x1="${26 + Math.sin(a) * r1}" y1="${26 - Math.cos(a) * r1}" x2="${26 + Math.sin(a) * r2}" y2="${26 - Math.cos(a) * r2}"/>`;
    }).join('');
    const [l, r] = opts.ends ?? ['', ''];
    this.el.innerHTML = `
      <div class="rotary-body">
        <svg class="rotary-ticks" viewBox="0 0 52 52">${ticks}</svg>
        <div class="rotary-skirt"><div class="rotary-cap"><i></i></div></div>
      </div>
      <div class="rotary-legend"><span>${l}</span><b>${opts.label}</b><span>${r}</span></div>`;
    this.cap = this.el.querySelector('.rotary-skirt')!;

    let startY = 0;
    let startX = 0;
    let startV = 0;
    const area = this.el.querySelector<HTMLElement>('.rotary-body')!;
    area.addEventListener('pointerdown', (e) => {
      area.setPointerCapture(e.pointerId);
      startY = e.clientY;
      startX = e.clientX;
      startV = this.value;
      this.el.classList.add('touched');
      this.onTouch(true);
    });
    area.addEventListener('pointermove', (e) => {
      if (!area.hasPointerCapture(e.pointerId)) return;
      // Voller Regelweg über ~180 px; mit Shift (Maus) viermal feiner
      const d = ((startY - e.clientY + (e.clientX - startX)) / 180) * (e.shiftKey ? 0.25 : 1);
      let v = Math.min(1, Math.max(0, startV + d));
      if (opts.detent && Math.abs(v - 0.5) < 0.025) v = 0.5;
      this.set(v, true);
    });
    const end = (e: PointerEvent) => {
      if (area.hasPointerCapture(e.pointerId)) area.releasePointerCapture(e.pointerId);
      this.el.classList.remove('touched');
      this.onTouch(false);
    };
    area.addEventListener('pointerup', end);
    area.addEventListener('pointercancel', end);
    onDoubleTap(area, () => this.set(opts.def, true));
  }

  get norm(): number {
    return this.value;
  }

  set(n: number, emit = false): void {
    this.value = n;
    this.cap.style.transform = `rotate(${(n - 0.5) * 270}deg)`;
    if (emit) this.onChange(n);
  }
}
