// Hardware-artige Bedienelemente: Langhub-Fader, Drehregler, analoges VU-Meter.
// Alles touch-tauglich über Pointer Events (Finger, Maus, Stift).

// Fader-Kennlinie liegt in fader.ts (auch die Automation braucht sie)
import { faderDbToPos, faderPosToDb } from '../fader';
import { readPeak } from '../audio/meter';
export { faderDbToPos, faderPosToDb };

/**
 * Größe eines Elements (CSS-Pixel), nachgeführt per ResizeObserver. Für Anzeigen, die jedes Bild
 * zeichnen: clientWidth dort abzufragen erzwingt nach jeder Stiländerung (Fader, Knöpfe) ein
 * neues Layout, bei 24 Kanalzügen also 24 Layouts pro Bild.
 */
export interface ElementSize {
  readonly w: number;
  readonly h: number;
}

export function observeSize(el: HTMLElement): ElementSize {
  if (typeof ResizeObserver === 'undefined') {
    return {
      get w() {
        return el.clientWidth;
      },
      get h() {
        return el.clientHeight;
      },
    };
  }
  const size = { w: 0, h: 0 };
  new ResizeObserver(() => {
    // Im Callback ist das Layout frisch, die Abfrage kostet nichts
    size.w = el.clientWidth;
    size.h = el.clientHeight;
  }).observe(el);
  return size;
}

/**
 * Text setzen, nur wenn er sich ändert, und dann den vorhandenen Textknoten ändern: textContent
 * ersetzt den Knoten (Stil neu berechnen, Knoten ein- und aushängen), bei Zählern und Anzeigen,
 * die jedes Bild laufen, spürbar mehr Arbeit.
 */
export function setText(el: HTMLElement, v: string): void {
  const n = el.firstChild;
  if (n && n.nodeType === Node.TEXT_NODE && !n.nextSibling) {
    if ((n as Text).data !== v) (n as Text).data = v;
  } else if (el.textContent !== v) el.textContent = v;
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
  /** Anfassen/Loslassen (Automation TOUCH schreibt nur, solange der Fader angefasst ist) */
  onTouch: (active: boolean) => void = () => {};
  /** Wird gerade angefasst: Anzeige-Updates von außen (Automation) überspringen */
  touched = false;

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
      this.touched = true;
      this.onTouch(true);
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
      if (!this.touched) return;
      this.touched = false;
      this.onTouch(false);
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
  onTouch: (active: boolean) => void = () => {};
  touched = false;
  private legend: HTMLElement;

  /** Beschriftung ändern (PAN bzw. BAL bei Stereo-Kanalzügen) */
  setLabel(label: string): void {
    if (this.legend.textContent !== label) this.legend.textContent = label;
  }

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
    this.legend = this.el.querySelector('.knob-legend b')!;

    let startY = 0;
    let startX = 0;
    let startV = 0;
    const area = this.cap;
    area.addEventListener('pointerdown', (e) => {
      area.setPointerCapture(e.pointerId);
      startY = e.clientY;
      startX = e.clientX;
      startV = this.value;
      this.touched = true;
      this.onTouch(true);
    });
    area.addEventListener('pointermove', (e) => {
      if (!area.hasPointerCapture(e.pointerId)) return;
      // vertikal oder horizontal ziehen, beides geht
      const d = (startY - e.clientY + (e.clientX - startX)) / 120;
      let v = Math.min(1, Math.max(-1, startV + d));
      if (Math.abs(v) < 0.04) v = 0; // Mittenrastung
      this.set(v, true);
    });
    const end = (e: PointerEvent) => {
      if (area.hasPointerCapture(e.pointerId)) area.releasePointerCapture(e.pointerId);
      if (!this.touched) return;
      this.touched = false;
      this.onTouch(false);
    };
    area.addEventListener('pointerup', end);
    area.addEventListener('pointercancel', end);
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
  /** Zweiter (roter) Zeiger für den rechten Kanal einer Stereo-Spur, null = ein Zeiger */
  private needleR: number | null = null;
  private peakLed: HTMLElement;
  private peakHold = 0;
  private data = new Float32Array(1024);
  private w = 0;
  private h = 0;
  private radius = 0;
  /** Zeigerlager (y) und Tick-Länge, wie sie drawFace für diese Größe berechnet hat */
  private cy = 0;
  private tick = 0;
  private size: ElementSize;
  /** Stereo-Kanalzug: Ziffernblatt trägt die Aufschrift STEREO wie ein Doppel-VU an der Konsole */
  private stereoFace = false;
  /** Kalibrierung: so viele dBFS (RMS) zeigen 0 VU (Mastering-Konsole: Lautheitsziel) */
  ref = VU_REF_DBFS;

  constructor(label = 'VU') {
    this.el = document.createElement('div');
    this.el.className = 'vu';
    this.canvas = document.createElement('canvas');
    this.size = observeSize(this.canvas);
    this.peakLed = document.createElement('div');
    this.peakLed.className = 'led peak-led';
    this.peakLed.title = 'Peak';
    this.el.append(this.canvas, this.peakLed);
    this.el.dataset.label = label;
  }

  private ensureFace(): boolean {
    const dpr = window.devicePixelRatio || 1;
    const { w, h } = this.size;
    if (!w || !h) return false;
    if (this.face && w === this.w && h === this.h) return true;
    this.drawFace(w, h, dpr);
    return true;
  }

  /** Aufschrift STEREO aufs Ziffernblatt (zeichnet es beim nächsten Bild neu) */
  setStereo(on: boolean): void {
    if (on === this.stereoFace) return;
    this.stereoFace = on;
    this.face = null;
  }

  private drawFace(w: number, h: number, dpr: number): void {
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
    const fs = Math.max(6, h * 0.12);
    const half = Math.sin((VU_SWEEP / 2) * (Math.PI / 180));
    // Schmale Meter (Narrow Mix) sind gebaut wie echte Mini-VUs: der Skalenbogen nutzt die ganze
    // Breite, die Zahlen stehen knapp darüber (an den Enden nach innen gerückt), das Zeigerlager
    // sitzt am unteren Rand. Vorher bestimmte die Zahlenbreite den Radius, und die Skala schrumpfte
    // zu einem kleinen Bogen unten in der Mitte.
    const narrow = w <= 60;
    const tick = narrow ? Math.max(2.5, h * 0.08) : h * 0.08;
    const labelR = narrow ? tick + fs * 0.85 : h * 0.17;
    let cy = h * 1.12;
    let r: number;
    if (narrow) {
      // Ticks müssen ganz ins Fenster passen, die Zahlen oben auch
      const top = fs * 0.6 + Math.max(1.5, h * 0.05);
      r = Math.max(6, Math.min(h * 0.86, (w / 2 - 2) / half - tick, cy - labelR - top));
      cy = Math.min(cy, r + labelR + top);
    } else {
      // Radius so wählen, dass Skala und Beschriftung auch auf breiten Metern ins Fenster passen
      r = Math.min(h * 0.86, (w / 2 - fs * 1.4) / half - labelR);
    }
    this.radius = r;
    this.cy = cy;
    this.tick = tick;
    // Skalenbogen: schwarz bis 0, rot ab 0
    const arc = (from: number, to: number, color: string, width: number) => {
      g.beginPath();
      g.arc(cx, cy, r, vuToAngle(from) - Math.PI / 2, vuToAngle(to) - Math.PI / 2);
      g.strokeStyle = color;
      g.lineWidth = width;
      g.stroke();
    };
    arc(VU_MIN, 0, '#222', narrow ? 1 : 1.2);
    arc(0, VU_MAX, '#c8201b', narrow ? 2.4 : 3.2);
    const ticks = [-20, -10, -7, -5, -3, -2, -1, 0, 1, 2, 3];
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.font = `600 ${fs}px "Arial Narrow", Arial, sans-serif`;
    // Schmale Meter nur mit den wichtigsten Zahlen, sonst laufen sie ineinander
    const shown = w > 60 ? ticks : w >= 56 ? [-20, -10, -5, 0, 3] : [-20, -7, 0, 3];
    for (const t of ticks) {
      const a = vuToAngle(t);
      const s = Math.sin(a);
      const c = Math.cos(a);
      g.beginPath();
      g.moveTo(cx + s * r, cy - c * r);
      g.lineTo(cx + s * (r + tick), cy - c * (r + tick));
      g.strokeStyle = t > 0 ? '#c8201b' : '#222';
      g.lineWidth = narrow ? 1 : 1.2;
      g.stroke();
      if (shown.includes(t)) {
        g.fillStyle = t >= 0 ? '#c8201b' : '#222';
        const text = t > 0 ? `+${t}` : `${Math.abs(t)}`;
        let x = cx + s * labelR + s * r;
        // Am Rand nach innen rücken statt abschneiden
        const tw = g.measureText(text).width / 2 + 1;
        if (narrow) x = Math.min(w - tw, Math.max(tw, x));
        g.fillText(text, x, cy - c * (r + labelR));
      }
    }
    g.fillStyle = '#222';
    g.font = `700 ${fs * 1.3}px Georgia, serif`;
    // Schmal ist kein Platz für die Aufschrift zwischen den Zahlen
    if (w >= 56) g.fillText(this.el.dataset.label ?? 'VU', cx, h * (this.stereoFace ? 0.55 : 0.62));
    // Stereo: kleine Zweitaufschrift unter VU (schmal nur ST), damit der Spurname frei bleibt
    if (this.stereoFace) {
      const sf = Math.max(6, fs * 0.8);
      g.font = `700 ${sf}px "Arial Narrow", Arial, sans-serif`;
      // Schmal: im freien Feld über der Lagerabdeckung, nicht zwischen den Skalenzahlen
      const sy = w >= 56 ? h * 0.77 : Math.min(h * 0.8, cy - r * 0.42, Math.min(h * 0.86, cy - 2) - sf * 0.6);
      g.fillText(w >= 56 ? 'STEREO' : 'ST', cx, sy);
    }
    if (narrow) {
      this.face = f;
      return;
    }
    // Minus/Plus-Zeichen an den Enden
    g.font = `700 ${fs}px Arial`;
    g.fillText('–', w * 0.09, h * 0.2);
    g.fillStyle = '#c8201b';
    g.fillText('+', w * 0.91, h * 0.2);
    this.face = f;
  }

  /**
   * Neue Messung einspeisen und zeichnen. dt in s. Mit zwei Analysern (Stereo-Spur) zeigt das
   * Instrument wie ein Doppelzeiger-VU zwei Zeiger: schwarz links, rot rechts.
   */
  update(src: AnalyserNode | readonly AnalyserNode[] | null, dt: number): void {
    const list = src === null ? [] : Array.isArray(src) ? src : [src as AnalyserNode];
    const stereo = list.length >= 2;
    if (stereo !== (this.needleR !== null)) {
      this.needleR = stereo ? this.needle : null;
      this.el.classList.toggle('vu-dual', stereo);
    }
    const [l, pl] = this.measure(list[0] ?? null);
    let peak = pl;
    const k = 1 - Math.exp(-dt / 0.065);
    const ang = this.ballistics(this.needle, l, k);
    this.needle = this.angleToVu(ang);
    let angR: number | null = null;
    if (this.needleR !== null) {
      const [r, pr] = this.measure(list[1]);
      peak = Math.max(peak, pr);
      angR = this.ballistics(this.needleR, r, k);
      this.needleR = this.angleToVu(angR);
    }
    // Peak-LED: leuchtet bei > -1 dBFS und hält kurz nach
    if (peak > 0.89) this.peakHold = 0.6;
    else this.peakHold = Math.max(0, this.peakHold - dt);
    this.peakLed.classList.toggle('on', this.peakHold > 0);
    this.draw(ang, angR);
  }

  /** RMS in VU und Spitzenwert eines Analysers */
  private measure(analyser: AnalyserNode | null): [number, number] {
    if (!analyser) return [VU_MIN - 5, 0];
    analyser.getFloatTimeDomainData(this.data);
    let sum = 0;
    let peak = 0;
    for (let i = 0; i < this.data.length; i++) {
      const v = this.data[i];
      sum += v * v;
      const a = Math.abs(v);
      if (a > peak) peak = a;
    }
    const rms = Math.sqrt(sum / this.data.length);
    // Peak-LED: Spitze seit dem letzten Bild, lückenlos (das RMS-Fenster oben ist kürzer)
    peak = Math.max(peak, readPeak(analyser));
    return [rms > 0 ? 20 * Math.log10(rms) - this.ref : VU_MIN - 5, peak];
  }

  /** VU-Ballistik: ~300 ms Integrationszeit, auf den Zeigerwinkel angewendet */
  private ballistics(needle: number, vu: number, k: number): number {
    const target = vuToAngle(Math.min(VU_MAX + 1, vu));
    const cur = vuToAngle(needle);
    return cur + (target - cur) * k;
  }

  private angleToVu(ang: number): number {
    const minFrac = Math.pow(10, VU_MIN / 20) / Math.pow(10, VU_MAX / 20);
    const f = (ang * (180 / Math.PI) + VU_SWEEP / 2) / VU_SWEEP;
    const frac = minFrac + f * (1 - minFrac);
    return frac <= 0 ? VU_MIN - 5 : 20 * Math.log10(frac * Math.pow(10, VU_MAX / 20));
  }

  /** Zuletzt gezeichnete Zeiger und Ziffernblatt: steht der Zeiger still, bleibt das Bild stehen */
  private shown: { ang: number; angR: number | null; face: HTMLCanvasElement | null } = { ang: NaN, angR: null, face: null };

  private draw(ang: number, angR: number | null = null): void {
    if (!this.ensureFace()) return;
    // Ruhender Zeiger (Transport steht, Stille): nicht jedes Bild neu zeichnen, spart auf dem
    // Handy viel Rechenzeit im Mixer. Unterhalb von 1/1000 Grad sieht man keinen Unterschied.
    const same = (a: number | null, b: number | null) => (a === null || b === null ? a === b : Math.abs(a - b) < 2e-5);
    const last = this.shown;
    if (last.face === this.face && same(last.ang, ang) && same(last.angR, angR)) return;
    this.shown = { ang, angR, face: this.face };
    const g = this.canvas.getContext('2d')!;
    const dpr = window.devicePixelRatio || 1;
    const w = this.w;
    const h = this.h;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.drawImage(this.face!, 0, 0);
    g.scale(dpr, dpr);
    const cx = w / 2;
    const cy = this.cy;
    // Schmal: Zeigerspitze endet in den Ticks, nicht in den Zahlen
    const len = w <= 60 ? this.radius + this.tick * 0.9 : this.radius * 1.16;
    // Zeiger mit leichtem Schatten; beim Doppelzeiger-VU zuerst der rote (rechts) darunter
    const needles: [number, string][] = angR === null ? [[ang, '#111']] : [[angR, '#c8201b'], [ang, '#111']];
    for (const [a, color] of needles) {
      const x = cx + Math.sin(a) * len;
      const y = cy - Math.cos(a) * len;
      g.strokeStyle = 'rgba(0,0,0,0.18)';
      g.lineWidth = 2;
      g.beginPath();
      g.moveTo(cx + 2, cy);
      g.lineTo(x + 2, y + 1);
      g.stroke();
      g.strokeStyle = color;
      g.lineWidth = 1.1;
      g.beginPath();
      g.moveTo(cx, cy);
      g.lineTo(x, y);
      g.stroke();
    }
    // Abdeckung des Zeigerlagers
    g.fillStyle = '#2a2a2a';
    const cover = Math.min(h * 0.86, cy - 2);
    g.fillRect(0, cover, w, h - cover);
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
  /** Eine LED-Kette je Kanal: eine bei Mono-Spuren, zwei schmale bei Stereo-Spuren */
  private cols: { leds: HTMLElement[]; level: number }[] = [];
  /** Kanalzahl ohne Messsignal: Stereo-Spuren zeigen auch in Ruhe zwei LED-Ketten */
  private base = 1;
  private static readonly STEPS = [-42, -36, -30, -24, -18, -12, -9, -6, -3, -1];

  constructor() {
    this.el = document.createElement('div');
    this.el.className = 'led-meter';
    this.setChannels(1);
  }

  /** Stereo-Spur: zwei LED-Ketten auch ohne Signal (wie ein Stereo-Meter an der Konsole) */
  setStereo(on: boolean): void {
    this.base = on ? 2 : 1;
    this.setChannels(this.base);
  }

  private setChannels(n: number): void {
    if (n === this.cols.length) return;
    this.el.innerHTML = '';
    this.el.classList.toggle('stereo', n === 2);
    this.cols = Array.from({ length: n }, () => {
      const col = document.createElement('div');
      col.className = 'led-col';
      const leds = LedMeter.STEPS.map((db) => {
        const l = document.createElement('i');
        l.className = db >= -3 ? 'red' : db >= -12 ? 'yellow' : 'green';
        col.prepend(l);
        return l;
      });
      this.el.append(col);
      return { leds, level: 0 };
    });
  }

  update(src: AnalyserNode | readonly AnalyserNode[] | null, dt: number): void {
    const list = src === null ? [] : Array.isArray(src) ? src : [src as AnalyserNode];
    this.setChannels(list.length >= 2 ? 2 : list.length === 1 ? 1 : this.base);
    this.cols.forEach((col, c) => {
      const analyser = list[c] ?? null;
      // Spitze seit dem letzten Bild, lückenlos (audio/meter.ts)
      const peak = analyser ? readPeak(analyser) : 0;
      // schneller Anstieg, langsamer Abfall wie ein PPM
      col.level = peak > col.level ? peak : col.level * Math.exp(-dt / 0.35);
      const db = col.level > 0 ? 20 * Math.log10(col.level) : -100;
      LedMeter.STEPS.forEach((s, i) => col.leds[i].classList.toggle('on', db >= s));
    });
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
