// Tonhöhenkorrektur (PITCH TUNE) für Gesang und Rap, Sample für Sample. Läuft im DSP-Worklet
// (audio/dsp-worklet.ts), live und beim Export; hier ohne Web Audio, damit testbar.
//
// 1. Erkennung: Die Stimme wird tiefpassgefiltert und auf ~12 kHz heruntergetastet. Alle ~8 ms
//    sucht YIN (de Cheveigné/Kawahara 2002) die Grundfrequenz zwischen 65 und 1100 Hz.
// 2. Ziel: nächster erlaubter Ton aus Tonart und Skala, mit etwas Hysterese, damit der Ton an der
//    Grenze zwischen zwei Noten nicht hin und her springt. RETUNE glättet die Korrektur: kurz =
//    harter Roboter-Effekt (Tonhöhe springt von Note zu Note), lang = natürlich, Vibrato bleibt.
// 3. Verschiebung: Verzögerungsleitung, die mit dem Faktor 2^(Korrektur/12) ausgelesen wird. Läuft
//    der Lesekopf aus seinem Fenster, springt er um genau eine erkannte Periode zurück bzw. vor und
//    blendet dabei kurz über. Weil der Sprung eine ganze Periode ist, passt die Wellenform an der
//    Naht, das klingt sauber (Prinzip wie PSOLA, aber sehr billig). Formanten bleiben dadurch
//    erhalten, es gibt keinen Mickymaus-Effekt bei kleinen Korrekturen.
//
// Ohne erkannten Ton (Konsonanten, Atmer, Pausen) läuft das Signal unverändert durch.

/** Laufzeit in Samples (fest, damit der Laufzeitausgleich stimmt): Mitte des Lesefensters */
export const TUNE_LATENCY = 576;

export const TUNE_KEYS = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'H'];
export const TUNE_SCALES = ['CHROM', 'DUR', 'MOLL', 'HARM', 'PENTA'];

/** Erlaubte Halbtöne über dem Grundton je Skala (Reihenfolge wie TUNE_SCALES) */
const SCALE_STEPS: readonly (readonly number[])[] = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
  [0, 2, 4, 5, 7, 9, 11], // Dur
  [0, 2, 3, 5, 7, 8, 10], // natürliches Moll
  [0, 2, 3, 5, 7, 8, 11], // harmonisch Moll
  [0, 3, 5, 7, 10], // Moll-Pentatonik
];

/** 12 Flags: Tonklasse (0 = C) gehört zur Skala */
export function scaleMask(key: number, scale: number): boolean[] {
  const steps = SCALE_STEPS[Math.round(scale)] ?? SCALE_STEPS[0];
  const k = ((Math.round(key) % 12) + 12) % 12;
  const mask = new Array<boolean>(12).fill(false);
  for (const s of steps) mask[(k + s) % 12] = true;
  return mask;
}

/** Nächste erlaubte Note (MIDI) zu einer Tonhöhe m (MIDI, gebrochen) */
export function nearestNote(m: number, mask: readonly boolean[]): number {
  const base = Math.round(m);
  for (let d = 0; d <= 6; d++) {
    // Bei gleichem Abstand gewinnt die näher liegende Seite
    const a = base + d;
    const b = base - d;
    const okA = mask[((a % 12) + 12) % 12];
    const okB = mask[((b % 12) + 12) % 12];
    if (okA && okB) return Math.abs(a - m) <= Math.abs(b - m) ? a : b;
    if (okA) return a;
    if (okB) return b;
  }
  return base;
}

/** Halbtöne Abstand, um die eine neue Note näher sein muss, bevor das Ziel wechselt */
export const TUNE_HYSTERESIS = 0.2;

/** Ziel wählen: bleibt bei der bisherigen Note, solange die neue nicht deutlich näher ist */
export function chooseTarget(m: number, current: number | null, mask: readonly boolean[]): number {
  const cand = nearestNote(m, mask);
  if (current === null || cand === current || !mask[((current % 12) + 12) % 12]) return cand;
  return Math.abs(m - current) - Math.abs(m - cand) > TUNE_HYSTERESIS ? cand : current;
}

export const midiOf = (hz: number) => 69 + 12 * Math.log2(hz / 440);

/** Anzeige-Wert für das Meter: 0 = kein Ton, sonst Zielnote + (Korrektur in Cent + 100) / 1000 */
export function encodeTune(note: number, cents: number): number {
  const c = Math.max(-99, Math.min(99, Math.round(cents)));
  return Math.max(1, Math.round(note)) + (c + 100) / 1000;
}

export function decodeTune(v: number): { note: number; cents: number } | null {
  if (!(v > 0)) return null;
  const note = Math.floor(v);
  return { note, cents: Math.round((v - note) * 1000) - 100 };
}

/** Notenname wie auf der Anzeige, z. B. "A3" (MIDI 57) */
export function noteName(note: number): string {
  return `${TUNE_KEYS[((note % 12) + 12) % 12]}${Math.floor(note / 12) - 1}`;
}

/** So viele Analysen (je ~8 ms) am Tonanfang ohne Hysterese */
const ONSET_HOPS = 6;
const F_MIN = 65;
const F_MAX = 1100;
const YIN_THRESHOLD = 0.15;
/** Unter diesem Pegel (RMS des Analysefensters) gilt das Signal als Pause */
const SILENCE = 0.003;

/** RBJ-Tiefpass 2. Ordnung (mono) für den Analyseweg */
class Lowpass {
  private b0 = 1;
  private b1 = 0;
  private b2 = 0;
  private a1 = 0;
  private a2 = 0;
  private x1 = 0;
  private x2 = 0;
  private y1 = 0;
  private y2 = 0;

  constructor(sr: number, freq: number) {
    const w = (2 * Math.PI * Math.min(freq, sr * 0.45)) / sr;
    const alpha = Math.sin(w) / (2 * Math.SQRT1_2);
    const c = Math.cos(w);
    const a0 = 1 + alpha;
    this.b0 = (1 - c) / 2 / a0;
    this.b1 = (1 - c) / a0;
    this.b2 = this.b0;
    this.a1 = (-2 * c) / a0;
    this.a2 = (1 - alpha) / a0;
  }

  reset(): void {
    this.x1 = this.x2 = this.y1 = this.y2 = 0;
  }

  tick(x: number): number {
    const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1;
    this.x1 = x;
    this.y2 = this.y1;
    this.y1 = Math.abs(y) < 1e-20 ? 0 : y;
    return y;
  }
}

/**
 * YIN auf x[0 … w + maxLag): liefert die Periode in Samples (gebrochen) oder 0, wenn kein Ton
 * erkannt wurde. diff muss mindestens maxLag + 1 lang sein (Arbeitsspeicher).
 */
export function yinPeriod(x: Float32Array, w: number, minLag: number, maxLag: number, diff: Float32Array, threshold = YIN_THRESHOLD): number {
  let energy = 0;
  for (let j = 0; j < w; j++) energy += x[j] * x[j];
  if (Math.sqrt(energy / w) < SILENCE) return 0;
  diff[0] = 1;
  let sum = 0;
  let found = -1;
  for (let tau = 1; tau <= maxLag; tau++) {
    let d = 0;
    for (let j = 0; j < w; j++) {
      const v = x[j] - x[j + tau];
      d += v * v;
    }
    sum += d;
    // Kumulative mittlere Normierung (CMNDF)
    diff[tau] = sum > 0 ? (d * tau) / sum : 1;
    if (found < 0 && tau > minLag + 1 && diff[tau - 1] < threshold && diff[tau - 1] <= diff[tau]) {
      found = tau - 1;
      break;
    }
  }
  if (found < 0) return 0;
  // Parabel durch die drei Punkte um das Minimum: Periode mit Bruchteil
  const a = diff[found - 1];
  const b = diff[found];
  const c = diff[found + 1];
  const den = a - 2 * b + c;
  const shift = den > 0 ? (0.5 * (a - c)) / den : 0;
  return found + Math.max(-0.5, Math.min(0.5, shift));
}

/** Hermite-Interpolation (4 Punkte) im Ringpuffer; pos = Leseposition mit Bruchteil */
function readHermite(buf: Float32Array, mask: number, pos: number): number {
  const i = Math.floor(pos);
  const f = pos - i;
  const xm1 = buf[(i - 1) & mask];
  const x0 = buf[i & mask];
  const x1 = buf[(i + 1) & mask];
  const x2 = buf[(i + 2) & mask];
  const c1 = 0.5 * (x1 - xm1);
  const c2 = xm1 - 2.5 * x0 + 2 * x1 - 0.5 * x2;
  const c3 = 0.5 * (x2 - xm1) + 1.5 * (x0 - x1);
  return ((c3 * f + c2) * f + c1) * f + x0;
}

export class PitchTuneDsp {
  // Analyse (heruntergetastet)
  private readonly dec: number;
  private readonly dsr: number;
  private readonly lp1: Lowpass;
  private readonly lp2: Lowpass;
  private readonly win: number;
  private readonly minLag: number;
  private readonly maxLag: number;
  private readonly hop: number;
  private readonly ana: Float32Array;
  private readonly frame: Float32Array;
  private readonly diff: Float32Array;
  private anaPos = 0;
  private anaFill = 0;
  private decPhase = 0;
  private sinceHop = 0;

  // Regelung
  private mask = scaleMask(0, 0);
  private speedMs = 40;
  private target: number | null = null;
  /** Analysen, seit der aktuelle Ton erkannt wird; am Tonanfang noch ohne Hysterese */
  private held = 0;
  private corr = 0;
  private unvoicedHops = 0;
  /** Erkannte Periode in Samples (volle Rate), 0 = keine */
  private period = 0;
  private ratioTarget = 1;
  private ratio = 1;
  private readonly ratioK: number;

  // Verschiebung
  private readonly bufL: Float32Array;
  private readonly bufR: Float32Array;
  private readonly bmask: number;
  private w = 0;
  private d = TUNE_LATENCY;
  private d2 = 0;
  private fade = 0;
  private fadeLen = 0;
  private readonly dLo: number;
  private readonly fallbackP: number;
  private readonly fadeMin: number;
  private readonly fadeMax: number;

  /** Letzter Anzeigewert (encodeTune) */
  readout = 0;

  constructor(sr: number) {
    this.dec = Math.max(1, Math.round(sr / 12000));
    this.dsr = sr / this.dec;
    this.lp1 = new Lowpass(sr, 1400);
    this.lp2 = new Lowpass(sr, 1400);
    this.minLag = Math.max(2, Math.floor(this.dsr / F_MAX));
    this.maxLag = Math.ceil(this.dsr / F_MIN);
    this.win = Math.ceil(this.dsr * 0.022);
    this.hop = Math.max(16, Math.round(this.dsr * 0.008));
    this.ana = new Float32Array(2048);
    this.frame = new Float32Array(this.win + this.maxLag + 1);
    this.diff = new Float32Array(this.maxLag + 2);
    this.ratioK = 1 - Math.exp(-1 / (0.003 * sr));
    let size = 1;
    while (size < TUNE_LATENCY * 2 + sr / F_MIN + 0.01 * sr + 8) size <<= 1;
    this.bufL = new Float32Array(size);
    this.bufR = new Float32Array(size);
    this.bmask = size - 1;
    this.dLo = Math.max(8, Math.round(0.004 * sr));
    this.fallbackP = Math.round(0.008 * sr);
    this.fadeMin = Math.round(0.003 * sr);
    this.fadeMax = Math.round(0.006 * sr);
  }

  set(p: Record<string, number>): void {
    this.mask = scaleMask(p.key ?? 0, p.scale ?? 0);
    this.speedMs = Math.max(0, p.speed ?? 40);
    if (this.target !== null && !this.mask[((this.target % 12) + 12) % 12]) this.target = null;
  }

  reset(): void {
    this.lp1.reset();
    this.lp2.reset();
    this.ana.fill(0);
    this.anaPos = this.anaFill = this.decPhase = this.sinceHop = 0;
    this.target = null;
    this.held = 0;
    this.corr = 0;
    this.unvoicedHops = 0;
    this.period = 0;
    this.ratio = this.ratioTarget = 1;
    this.bufL.fill(0);
    this.bufR.fill(0);
    this.w = 0;
    this.d = TUNE_LATENCY;
    this.fade = 0;
    this.readout = 0;
  }

  /** Eine Analyse: Tonhöhe suchen, Ziel und Korrektur nachführen */
  private analyse(): void {
    const n = this.win + this.maxLag;
    const len = this.ana.length;
    let src = this.anaPos - n;
    for (let j = 0; j < n; j++, src++) this.frame[j] = this.ana[((src % len) + len) % len];
    const hopS = this.hop / this.dsr;
    const per = this.anaFill >= n ? yinPeriod(this.frame, this.win, this.minLag, this.maxLag, this.diff) : 0;
    if (per > 0) {
      const f0 = this.dsr / per;
      const m = midiOf(f0);
      // Die ersten Analysen eines Tons sind unruhig (Einschwingen): da noch frei wählen, sonst
      // hält die Hysterese eine falsche Note fest
      this.target = chooseTarget(m, this.held < ONSET_HOPS ? null : this.target, this.mask);
      this.held++;
      let c = this.target - m;
      // Mehr als eine Quarte daneben: eher Fehlerkennung als falscher Ton, lieber nichts tun
      if (Math.abs(c) > 5) c = 0;
      const a = this.speedMs <= 1 ? 1 : 1 - Math.exp(-(hopS * 1000) / this.speedMs);
      // Neuer Ton nach einer Pause: Korrektur beginnt dort, wo die Stimme ist (bei hartem RETUNE sofort am Ziel)
      if (this.unvoicedHops > 6) this.corr = a >= 1 ? c : this.corr * 0.5;
      this.corr += (c - this.corr) * a;
      this.unvoicedHops = 0;
      this.period = per * this.dec;
      this.readout = encodeTune(this.target, this.corr * 100);
    } else {
      this.unvoicedHops++;
      if (this.unvoicedHops > 6) this.held = 0;
      // Kurze Lücken (Konsonanten) überbrücken, dann sanft zurück auf "keine Korrektur"
      if (this.unvoicedHops > 6) {
        this.corr *= Math.exp(-hopS / 0.04);
        this.readout = 0;
        if (this.unvoicedHops > 40) this.target = null;
      }
    }
    this.ratioTarget = Math.pow(2, Math.max(-6, Math.min(6, this.corr)) / 12);
  }

  /** Verarbeitet an Ort und Stelle; Rückgabe = Anzeigewert (encodeTune) */
  process(l: Float32Array, r: Float32Array, n = l.length): number {
    const stereo = r !== l;
    const { bufL, bufR, bmask, dec, ana } = this;
    const alen = ana.length;
    for (let i = 0; i < n; i++) {
      const xl = l[i];
      const xr = stereo ? r[i] : xl;
      // Analyseweg: mono, Tiefpass, heruntertasten
      const a = this.lp2.tick(this.lp1.tick(stereo ? 0.5 * (xl + xr) : xl));
      if (++this.decPhase >= dec) {
        this.decPhase = 0;
        ana[this.anaPos % alen] = a;
        this.anaPos = (this.anaPos + 1) % (alen * 1024);
        if (this.anaFill < alen) this.anaFill++;
        if (++this.sinceHop >= this.hop) {
          this.sinceHop = 0;
          this.analyse();
        }
      }

      const w = this.w;
      bufL[w & bmask] = xl;
      if (stereo) bufR[w & bmask] = xr;
      this.ratio += (this.ratioTarget - this.ratio) * this.ratioK;
      const ratio = this.ratio;

      let yl = readHermite(bufL, bmask, w - this.d);
      let yr = stereo ? readHermite(bufR, bmask, w - this.d) : yl;
      if (this.fade > 0) {
        // Überblenden vom alten Lesekopf (d2) auf den neuen (d), Raised-Cosine
        const t = this.fade / this.fadeLen;
        const g = 0.5 - 0.5 * Math.cos(Math.PI * t);
        const ol = readHermite(bufL, bmask, w - this.d2);
        yl = yl * (1 - g) + ol * g;
        if (stereo) yr = yr * (1 - g) + readHermite(bufR, bmask, w - this.d2) * g;
        this.d2 += 1 - ratio;
        this.fade--;
      }
      this.d += 1 - ratio;
      if (this.fade === 0) {
        const P = this.period > 0 ? this.period : this.fallbackP;
        const lo = Math.max(this.dLo, TUNE_LATENCY - P / 2);
        const hi = lo + P;
        if (this.d < lo || this.d > hi) {
          this.d2 = this.d;
          this.d += this.d < lo ? P : -P;
          // Weit daneben (Periode hat sich stark geändert): direkt ins Fenster
          while (this.d < lo) this.d += P;
          while (this.d > hi) this.d -= P;
          this.fadeLen = Math.round(Math.min(this.fadeMax, Math.max(this.fadeMin, P)));
          this.fade = this.fadeLen;
        }
      }
      l[i] = yl;
      if (stereo) r[i] = yr;
      this.w = (w + 1) & 0x3fffffff;
    }
    return this.readout;
  }
}
