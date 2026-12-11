// Signalverarbeitung der Mastering-Konsole (neben Bus-Kompressor und Limiter in masterdsp.ts):
//
//   MasterEqDsp   INPUT (Trim, Phasendreher) + M/S-EQ (Hochpass, LOW, LO MID, HI MID, HIGH)
//   StereoDsp     Breite (Mitte/Seite) + BASS MONO
//   LoudnessDsp   Messung nach ITU-R BS.1770: K-bewertete Energie je 100 ms, True Peak, Korrelation
//
// Läuft im DSP-Worklet (dsp-worklet.ts) und ist 1:1 in die Rust-Engine übertragen
// (src-tauri/src/audio/mastering.rs, Referenz scripts/mastering-fixture.ts): in doppelter
// Genauigkeit rechnen, als Float32 ablegen, Blöcke zu 128 Samples.
import { type FilterSetting, biquadCoefs, biquadMagnitude } from '../eq';
import { LIMIT_TP_DELAY, MASTER_EQ_BANDS, MASTER_EQ_Q, type MasterEq, type MasterInput } from '../master';
import { TP_TAPS } from './masterdsp';

/** Zeitkonstante für Reglerbewegungen (s), wie im Kanalzug */
const SMOOTH_S = 0.015;
/** Butterworth-Güte in dB (BiquadFilterNode-Hochpass rechnet Q in dB): 20·log10(1/√2) */
export const BUTTERWORTH_Q_DB = -3.010299956639812;
/** Zeitkonstante der Breite (s) */
const WIDTH_TAU = 0.02;

const lin = (db: number) => Math.pow(10, db / 20);

function near(v: number, target: number, eps: number): number {
  return Math.abs(v - target) <= eps ? target : v;
}

/** Direktform I über einen Block, Zustand st[o..o+4] (wie biquad in stripdsp.ts) */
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

/** Ein Sample durch einen Biquad (Direktform I, Zustand st[o..o+4]) */
function biquad1(v: number, c: Float64Array, st: Float64Array, o: number): number {
  let y = c[0] * v + c[1] * st[o] + c[2] * st[o + 1] - c[3] * st[o + 2] - c[4] * st[o + 3];
  if (y < 1e-25 && y > -1e-25) y = 0;
  st[o + 1] = st[o];
  st[o] = v;
  st[o + 3] = st[o + 2];
  st[o + 2] = y;
  return y;
}

// ---------------------------------------------------------------- INPUT + M/S-EQ

export interface MasterEqParams {
  input: MasterInput;
  eq: MasterEq;
}

interface EqSlot {
  target: FilterSetting;
  cur: FilterSetting;
  live: boolean;
  /** Wirkt auf Mitte / Seite */
  m: boolean;
  s: boolean;
  coefs: Float64Array;
  /** Zustand Mitte (0..4) und Seite (4..8) */
  state: Float64Array;
}

export class MasterEqDsp {
  private gl = 1;
  private gr = 1;
  private glT = 1;
  private grT = 1;
  private mix = 0;
  private mixT = 0;
  private hpf: EqSlot;
  private bands: EqSlot[];
  private wl = new Float32Array(128);
  private wr = new Float32Array(128);
  private first = true;

  constructor(private sr: number) {
    const slot = (type: BiquadFilterType, freq: number): EqSlot => ({
      target: { type, frequency: freq, Q: type === 'highpass' ? BUTTERWORTH_Q_DB : MASTER_EQ_Q, gain: 0 },
      cur: { type, frequency: freq, Q: type === 'highpass' ? BUTTERWORTH_Q_DB : MASTER_EQ_Q, gain: 0 },
      live: false,
      m: true,
      s: true,
      coefs: new Float64Array(5),
      state: new Float64Array(8),
    });
    this.hpf = slot('highpass', 20);
    this.bands = MASTER_EQ_BANDS.map((b) => slot(b.type, b.def));
  }

  set(p: MasterEqParams): void {
    const { input, eq } = p;
    this.glT = lin(input.trim) * (input.phaseL ? -1 : 1);
    this.grT = lin(input.trim) * (input.phaseR ? -1 : 1);
    this.mixT = eq.on ? 1 : 0;
    // Hochpass: ein, aus oder neue Frequenz (springt, die Rasten sind grob)
    const h = this.hpf;
    if (eq.hpf > 0) {
      if (!h.live) h.state.fill(0);
      h.live = true;
      h.target.frequency = eq.hpf;
      h.cur.frequency = eq.hpf;
      biquadCoefs(h.cur, this.sr, h.coefs);
    } else h.live = false;
    eq.bands.forEach((b, i) => {
      const s = this.bands[i];
      if (!s) return;
      const m = b.ch !== 's';
      const sd = b.ch !== 'm';
      // Kanal neu dazu: dort frisch anfangen
      if (m && !s.m) s.state.fill(0, 0, 4);
      if (sd && !s.s) s.state.fill(0, 4, 8);
      s.m = m;
      s.s = sd;
      s.target.frequency = b.freq;
      s.target.gain = b.gain;
      if (!s.live && b.gain !== 0) {
        // Neu zugeschaltet: sofort auf dem Wert
        s.state.fill(0);
        s.cur.frequency = b.freq;
        s.cur.gain = b.gain;
        s.live = true;
        biquadCoefs(s.cur, this.sr, s.coefs);
      }
    });
    if (this.first) {
      this.first = false;
      this.gl = this.glT;
      this.gr = this.grT;
      this.mix = this.mixT;
    }
  }

  reset(): void {
    this.gl = this.glT;
    this.gr = this.grT;
    this.mix = this.mixT;
    this.hpf.state.fill(0);
    for (const s of this.bands) {
      s.state.fill(0);
      s.cur.frequency = s.target.frequency;
      s.cur.gain = s.target.gain;
      s.live = s.cur.gain !== 0;
      if (s.live) biquadCoefs(s.cur, this.sr, s.coefs);
    }
  }

  /** Rechnet einen Block an Ort und Stelle. Liefert 0 (keine Pegelreduktion). */
  process(l: Float32Array, r: Float32Array, n = l.length): number {
    // INPUT: Trim und Phase gleiten linear über den Block
    const gl0 = this.gl;
    const gr0 = this.gr;
    if (gl0 !== this.glT || gr0 !== this.grT || gl0 !== 1 || gr0 !== 1) {
      const sl = (this.glT - gl0) / n;
      const sr = (this.grT - gr0) / n;
      let a = gl0;
      let b = gr0;
      for (let i = 0; i < n; i++) {
        a += sl;
        b += sr;
        l[i] *= a;
        r[i] *= b;
      }
      this.gl = this.glT;
      this.gr = this.grT;
    }
    // EQ
    const m0 = this.mix;
    const m1 = this.mixT;
    if (m0 === 0 && m1 === 0) return 0;
    const k = Math.exp(-n / (SMOOTH_S * this.sr));
    this.glide(k);
    if (this.wl.length < n) {
      this.wl = new Float32Array(n);
      this.wr = new Float32Array(n);
    }
    const wl = this.wl;
    const wr = this.wr;
    for (let i = 0; i < n; i++) {
      wl[i] = l[i];
      wr[i] = r[i];
    }
    const h = this.hpf;
    if (h.live) {
      biquad(wl, n, h.coefs, h.state, 0);
      biquad(wr, n, h.coefs, h.state, 4);
    }
    if (this.bands.some((s) => s.live)) {
      // Mitte/Seite: wl = M, wr = S
      for (let i = 0; i < n; i++) {
        const a = wl[i];
        const b = wr[i];
        wl[i] = (a + b) * 0.5;
        wr[i] = (a - b) * 0.5;
      }
      for (const s of this.bands) {
        if (!s.live) continue;
        if (s.m) biquad(wl, n, s.coefs, s.state, 0);
        if (s.s) biquad(wr, n, s.coefs, s.state, 4);
      }
      for (let i = 0; i < n; i++) {
        const a = wl[i];
        const b = wr[i];
        wl[i] = a + b;
        wr[i] = a - b;
      }
    }
    if (m0 === 1 && m1 === 1) {
      l.set(wl.subarray(0, n));
      r.set(wr.subarray(0, n));
    } else {
      const step = (m1 - m0) / n;
      let w = m0;
      for (let i = 0; i < n; i++) {
        w += step;
        l[i] = l[i] + (wl[i] - l[i]) * w;
        r[i] = r[i] + (wr[i] - r[i]) * w;
      }
    }
    this.mix = m1;
    return 0;
  }

  private glide(k: number): void {
    for (const s of this.bands) {
      if (!s.live) continue;
      const c = s.cur;
      const t = s.target;
      if (c.frequency === t.frequency && c.gain === t.gain) {
        if (t.gain === 0) s.live = false;
        continue;
      }
      c.frequency = near(t.frequency + (c.frequency - t.frequency) * k, t.frequency, t.frequency * 1e-4);
      c.gain = near(t.gain + (c.gain - t.gain) * k, t.gain, 1e-3);
      biquadCoefs(c, this.sr, s.coefs);
    }
  }

  /** Rechnende Filter (für Tests) */
  get activeFilters(): number {
    return (this.hpf.live ? 1 : 0) + this.bands.filter((s) => s.live).length;
  }
}

/** Frequenzgang des Master-EQs (dB) für Mitte und Seite an den Frequenzen freqs */
export function masterEqResponse(eq: MasterEq, freqs: ArrayLike<number>, sr: number): { m: Float32Array; s: Float32Array } {
  const m = new Float32Array(freqs.length);
  const s = new Float32Array(freqs.length);
  if (!eq.on) return { m, s };
  const hpf: FilterSetting | null = eq.hpf > 0 ? { type: 'highpass', frequency: eq.hpf, Q: BUTTERWORTH_Q_DB, gain: 0 } : null;
  for (let i = 0; i < freqs.length; i++) {
    const f = freqs[i];
    let gm = hpf ? biquadMagnitude(hpf, f, sr) : 1;
    let gs = gm;
    eq.bands.forEach((b, k) => {
      if (b.gain === 0) return;
      const spec = MASTER_EQ_BANDS[k];
      const g = biquadMagnitude({ type: spec.type, frequency: b.freq, Q: MASTER_EQ_Q, gain: b.gain }, f, sr);
      if (b.ch !== 's') gm *= g;
      if (b.ch !== 'm') gs *= g;
    });
    m[i] = 20 * Math.log10(Math.max(gm, 1e-6));
    s[i] = 20 * Math.log10(Math.max(gs, 1e-6));
  }
  return { m, s };
}

// ---------------------------------------------------------------- STEREO: Breite + BASS MONO

export interface StereoParams {
  /** 0 … 200 % */
  amount: number;
  /** Hz, 0 = aus */
  bassMono: number;
}

export class StereoDsp {
  private w = 1;
  private wT = 1;
  private k: number;
  private bass = 0;
  private coefs = new Float64Array(5);
  /** Zwei Hochpässe hintereinander (24 dB/Oktave) auf dem Seitensignal */
  private state = new Float64Array(8);
  private first = true;

  constructor(private sr: number) {
    this.k = Math.exp(-1 / (WIDTH_TAU * sr));
  }

  set(p: StereoParams): void {
    this.wT = p.amount / 100;
    if (p.bassMono !== this.bass) {
      if (this.bass === 0) this.state.fill(0);
      this.bass = p.bassMono;
      if (this.bass > 0) biquadCoefs({ type: 'highpass', frequency: this.bass, Q: BUTTERWORTH_Q_DB, gain: 0 }, this.sr, this.coefs);
    }
    if (this.first) {
      this.first = false;
      this.w = this.wT;
    }
  }

  reset(): void {
    this.w = this.wT;
    this.state.fill(0);
  }

  process(l: Float32Array, r: Float32Array, n = l.length): number {
    const { k, wT, coefs, state } = this;
    const bass = this.bass > 0;
    let w = this.w;
    for (let i = 0; i < n; i++) {
      const x = l[i];
      const y = r[i];
      const m = (x + y) * 0.5;
      let s = (x - y) * 0.5;
      if (bass) s = biquad1(biquad1(s, coefs, state, 0), coefs, state, 4);
      w = wT + (w - wT) * k;
      s *= w;
      l[i] = m + s;
      r[i] = m - s;
    }
    this.w = Math.abs(w - wT) < 1e-9 ? wT : w;
    return 0;
  }
}

// ---------------------------------------------------------------- Lautheit (BS.1770)

/** Länge eines Messblocks (s): Momentary = 4, Short-Term = 30 Blöcke */
export const LOUD_BLOCK_S = 0.1;
/** Werte je Block: Energie L, Energie R (K-bewertet, Mittelwert), True Peak (linear), ΣLR, ΣLL, ΣRR */
export const LOUD_FIELDS = 6;

/** K-Bewertung nach BS.1770 für jede Abtastrate (Formeln wie libebur128): Vorfilter + RLB-Hochpass */
export function kWeighting(sr: number): [Float64Array, Float64Array] {
  let f0 = 1681.974450955533;
  const G = 3.999843853973347;
  let Q = 0.7071752369554196;
  let K = Math.tan((Math.PI * f0) / sr);
  const Vh = Math.pow(10, G / 20);
  const Vb = Math.pow(Vh, 0.4996667741545416);
  let a0 = 1 + K / Q + K * K;
  const pre = Float64Array.of(
    (Vh + (Vb * K) / Q + K * K) / a0,
    (2 * (K * K - Vh)) / a0,
    (Vh - (Vb * K) / Q + K * K) / a0,
    (2 * (K * K - 1)) / a0,
    (1 - K / Q + K * K) / a0,
  );
  f0 = 38.13547087602444;
  Q = 0.5003270373238773;
  K = Math.tan((Math.PI * f0) / sr);
  a0 = 1 + K / Q + K * K;
  const rlb = Float64Array.of(1, -2, 1, (2 * (K * K - 1)) / a0, (1 - K / Q + K * K) / a0);
  return [pre, rlb];
}

/**
 * Misst, ohne das Signal zu verändern. Je 100 ms entsteht ein Block (LOUD_FIELDS Werte), den
 * take() abholt; Momentary, Short-Term, Integrated und LRA rechnet daraus loudness.ts.
 */
export class LoudnessDsp {
  private pre: Float64Array;
  private rlb: Float64Array;
  /** Filterzustände: L pre, L rlb, R pre, R rlb */
  private st = new Float64Array(16);
  private len: number;
  private count = 0;
  private acc = new Float64Array(LOUD_FIELDS);
  private out: number[] = [];
  /** Verlauf für True Peak, doppelt abgelegt: die letzten HW Werte liegen immer am Stück */
  private hl = new Float64Array(4 * LIMIT_TP_DELAY);
  private hr = new Float64Array(4 * LIMIT_TP_DELAY);
  private hPos = 0;

  constructor(sr: number) {
    [this.pre, this.rlb] = kWeighting(sr);
    this.len = Math.round(sr * LOUD_BLOCK_S);
  }

  set(): void {}

  reset(): void {
    this.st.fill(0);
    this.acc.fill(0);
    this.count = 0;
    this.hl.fill(0);
    this.hr.fill(0);
    this.hPos = 0;
  }

  /** Neue fertige Blöcke abholen (hintereinander, je LOUD_FIELDS Werte) */
  take(): number[] {
    const o = this.out;
    this.out = [];
    return o;
  }

  process(l: Float32Array, r: Float32Array, n = l.length): number {
    const { pre, rlb, st, acc, hl, hr } = this;
    const hw = hl.length >> 1;
    const [t1, t2, t3] = TP_TAPS;
    let hPos = this.hPos;
    for (let i = 0; i < n; i++) {
      const x = l[i];
      const y = r[i];
      const kl = biquad1(biquad1(x, pre, st, 0), rlb, st, 4);
      const kr = biquad1(biquad1(y, pre, st, 8), rlb, st, 12);
      acc[0] += kl * kl;
      acc[1] += kr * kr;
      acc[3] += x * y;
      acc[4] += x * x;
      acc[5] += y * y;
      // True Peak: Sample und drei Zwischenwerte (wie im Limiter)
      hl[hPos] = hl[hPos + hw] = x;
      hr[hPos] = hr[hPos + hw] = y;
      hPos = hPos + 1 === hw ? 0 : hPos + 1;
      let peak = Math.max(Math.abs(x), Math.abs(y));
      for (let ch = 0; ch < 2; ch++) {
        const h = ch ? hr : hl;
        let a = 0,
          b = 0,
          c = 0;
        for (let j = 0; j < hw; j++) {
          const v = h[hPos + j];
          a += v * t1[j];
          b += v * t2[j];
          c += v * t3[j];
        }
        peak = Math.max(peak, Math.abs(a), Math.abs(b), Math.abs(c));
      }
      if (peak > acc[2]) acc[2] = peak;
      if (++this.count === this.len) {
        this.out.push(acc[0] / this.len, acc[1] / this.len, acc[2], acc[3], acc[4], acc[5]);
        acc.fill(0);
        this.count = 0;
      }
    }
    this.hPos = hPos;
    return 0;
  }
}
