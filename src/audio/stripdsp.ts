// DSP des Kanalzugs: EQ (Hochpass, Bänder, Tiefpass) und Kanal-Kompressor in einem Durchgang.
// Läuft im DSP-Worklet als Prozessor 'ch-strip' (live und beim Export).
//
// Früher war jeder EQ-Filter ein eigener BiquadFilterNode und der Kompressor ein eigener
// Worklet-Knoten, dazu je ein wet/dry-Paar Gain-Knoten. Jeder Knoten kostet im Audiographen
// Verwaltung und Puffer pro 128er-Block; bei 32 Spuren war das spürbar mehr als die eigentliche
// Rechnung. Hier rechnet ein Knoten alles in einer Schleife pro Filter.
//
// Die Filterkoeffizienten sind dieselben wie bei BiquadFilterNode (biquadCoefs in eq.ts, Formeln
// der Web-Audio-Spezifikation), Zustände in doppelter Genauigkeit wie in Chrome. Neutrale Filter
// (0 dB, Hochpass/Tiefpass aus) rechnen nicht mit. Reglerbewegungen gleiten mit 15 ms
// Zeitkonstante (wie vorher setTargetAtTime), EQ IN und DYN IN blenden ebenso weich über.
import type { ChannelComp } from '../comp';
import { type ChannelEq, type FilterSetting, biquadCoefs, eqFilters, filterActive } from '../eq';
import { ChannelCompDsp } from './fxdsp';

export interface StripParams {
  eq: ChannelEq;
  comp: ChannelComp;
}

/** Zeitkonstante für Reglerbewegungen und Überblendungen (s), wie vorher setTargetAtTime */
const SMOOTH_S = 0.015;

interface Slot {
  /** Ziel (vom Modell) und aktueller, gleitender Wert */
  target: FilterSetting;
  cur: FilterSetting;
  /** Ziel ist klanglich wirksam */
  wanted: boolean;
  /** Filter rechnet gerade (wirksam oder gleitet noch in die Neutralstellung) */
  live: boolean;
  coefs: Float64Array;
  /** x1, x2, y1, y2 je Kanal */
  state: Float64Array;
}

export class ChannelStripDsp {
  private slots: Slot[] = [];
  private model = '';
  private comp: ChannelCompDsp;
  private preEq = false;
  /** Überblendung EQ IN / DYN IN: aktueller Wert und Ziel (0..1) */
  private eqMix = 0;
  private eqTarget = 0;
  private compMix = 0;
  private compTarget = 0;
  private first = true;
  private scratchL = new Float32Array(128);
  private scratchR = new Float32Array(128);

  constructor(private sr: number) {
    this.comp = new ChannelCompDsp(sr);
  }

  set(p: StripParams): void {
    const { eq, comp } = p;
    const filters = eqFilters(eq);
    if (eq.model !== this.model || filters.length !== this.slots.length) {
      // Anderes Modell: neue Bänder, ohne Gleiten
      this.model = eq.model;
      this.slots = filters.map((f) => ({
        target: { ...f },
        cur: { ...f },
        wanted: false,
        live: false,
        coefs: new Float64Array(5),
        state: new Float64Array(8),
      }));
    }
    filters.forEach((f, i) => {
      const s = this.slots[i];
      s.target = { ...f };
      s.wanted = filterActive(eq, f);
      // Neu zugeschaltete Filter und Typwechsel (Shelf ↔ Glocke) springen sofort auf den Wert
      if ((s.wanted && !s.live) || s.cur.type !== f.type || this.first) {
        if (!s.live) s.state.fill(0);
        s.cur = { ...f };
        s.live = s.wanted;
        biquadCoefs(s.cur, this.sr, s.coefs);
      }
    });
    this.comp.set({
      threshold: comp.threshold,
      ratio: comp.ratio,
      attack: comp.attack,
      release: comp.release,
      makeup: comp.makeup,
    });
    this.preEq = comp.preEq;
    this.eqTarget = eq.on ? 1 : 0;
    this.compTarget = comp.on ? 1 : 0;
    if (this.first) {
      this.eqMix = this.eqTarget;
      this.compMix = this.compTarget;
      this.first = false;
    }
  }

  reset(): void {
    for (const s of this.slots) {
      s.state.fill(0);
      s.cur = { ...s.target };
      s.live = s.wanted;
      biquadCoefs(s.cur, this.sr, s.coefs);
    }
    this.eqMix = this.eqTarget;
    this.compMix = this.compTarget;
    this.comp.reset();
  }

  /** Anzahl der Filter, die gerade rechnen (für Tests) */
  get activeFilters(): number {
    return this.slots.filter((s) => s.live).length;
  }

  /** Rechnet einen Block an Ort und Stelle; r === l bei Mono. Liefert die Pegelreduktion in dB. */
  process(l: Float32Array, r: Float32Array, n = l.length): number {
    const k = Math.exp(-n / (SMOOTH_S * this.sr));
    if (this.preEq) {
      const gr = this.dynStage(l, r, n, k);
      this.eqStage(l, r, n, k);
      return gr;
    }
    this.eqStage(l, r, n, k);
    return this.dynStage(l, r, n, k);
  }

  private scratch(n: number): [Float32Array, Float32Array] {
    if (this.scratchL.length < n) {
      this.scratchL = new Float32Array(n);
      this.scratchR = new Float32Array(n);
    }
    return [this.scratchL, this.scratchR];
  }

  /** Nächster Überblendwert; der Block blendet linear vom alten zum neuen Wert */
  private static glide(cur: number, target: number, k: number): number {
    const v = target + (cur - target) * k;
    return Math.abs(v - target) < 1e-4 ? target : v;
  }

  private eqStage(l: Float32Array, r: Float32Array, n: number, k: number): void {
    const from = this.eqMix;
    const to = ChannelStripDsp.glide(from, this.eqTarget, k);
    this.eqMix = to;
    if (from === 0 && to === 0) return;
    this.glideFilters(k);
    if (from === 1 && to === 1) {
      this.filter(l, r, n);
      return;
    }
    const [sl, sr] = this.scratch(n);
    sl.set(l.subarray(0, n));
    if (r !== l) sr.set(r.subarray(0, n));
    this.filter(sl, r !== l ? sr : sl, n);
    blend(l, sl, n, from, to);
    if (r !== l) blend(r, sr, n, from, to);
  }

  private dynStage(l: Float32Array, r: Float32Array, n: number, k: number): number {
    const from = this.compMix;
    const to = ChannelStripDsp.glide(from, this.compTarget, k);
    this.compMix = to;
    if (from === 0 && to === 0) {
      this.comp.reset();
      return 0;
    }
    if (from === 1 && to === 1) return this.comp.process(l, r, n);
    const [sl, sr] = this.scratch(n);
    sl.set(l.subarray(0, n));
    if (r !== l) sr.set(r.subarray(0, n));
    const gr = this.comp.process(sl, r !== l ? sr : sl, n);
    blend(l, sl, n, from, to);
    if (r !== l) blend(r, sr, n, from, to);
    return gr * to;
  }

  /** Lässt laufende Filter zum Ziel gleiten; neutral gewordene Filter fallen danach heraus. */
  private glideFilters(k: number): void {
    for (const s of this.slots) {
      if (!s.live) continue;
      const c = s.cur;
      const t = s.target;
      if (c.frequency === t.frequency && c.Q === t.Q && c.gain === t.gain) {
        if (!s.wanted) s.live = false;
        continue;
      }
      c.frequency = near(t.frequency + (c.frequency - t.frequency) * k, t.frequency, t.frequency * 1e-4);
      c.Q = near(t.Q + (c.Q - t.Q) * k, t.Q, 1e-4);
      c.gain = near(t.gain + (c.gain - t.gain) * k, t.gain, 1e-3);
      biquadCoefs(c, this.sr, s.coefs);
    }
  }

  /** Alle laufenden Filter hintereinander über den Block, Kanal für Kanal */
  private filter(l: Float32Array, r: Float32Array, n: number): void {
    for (const s of this.slots) {
      if (!s.live) continue;
      biquad(l, n, s.coefs, s.state, 0);
      if (r !== l) biquad(r, n, s.coefs, s.state, 4);
    }
  }
}

function near(v: number, target: number, eps: number): number {
  return Math.abs(v - target) <= eps ? target : v;
}

/** Direktform I wie BiquadFilterNode in Chrome */
function biquad(x: Float32Array, n: number, c: Float64Array, st: Float64Array, o: number): void {
  const b0 = c[0],
    b1 = c[1],
    b2 = c[2],
    a1 = c[3],
    a2 = c[4];
  let x1 = st[o],
    x2 = st[o + 1],
    y1 = st[o + 2],
    y2 = st[o + 3];
  for (let i = 0; i < n; i++) {
    const v = x[i];
    let y = b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    // Denormale vermeiden (Nachklingen in Stille)
    if (y < 1e-25 && y > -1e-25) y = 0;
    x2 = x1;
    x1 = v;
    y2 = y1;
    y1 = y;
    x[i] = y;
  }
  st[o] = x1;
  st[o + 1] = x2;
  st[o + 2] = y1;
  st[o + 3] = y2;
}

/** dry (in d) zu wet überblenden, Anteil linear von a nach b über den Block */
function blend(d: Float32Array, wet: Float32Array, n: number, a: number, b: number): void {
  const step = (b - a) / n;
  let m = a;
  for (let i = 0; i < n; i++) {
    m += step;
    d[i] += (wet[i] - d[i]) * m;
  }
}
