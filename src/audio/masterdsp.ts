// Signalverarbeitung von Bus-Kompressor und Limiter, Sample für Sample. Läuft im AudioWorklet
// (audio/dsp-worklet.ts), live und beim Export; hier ohne Web Audio, damit testbar.
import { BUS_KNEE_DB, BUS_SC_HPF, LIMIT_LOOKAHEAD, LIMIT_RELEASE, LIMIT_TP_DELAY, busReductionDb } from '../master';
import { biquadCoefs } from '../eq';

export interface BusCompParams {
  threshold: number;
  ratio: number;
  /** ms */
  attack: number;
  /** s, 0 = AUTO */
  release: number;
  /** dB */
  makeup: number;
  /** Anteil komprimiert in % (Parallelkompression), fehlt = 100 */
  mix?: number;
  /** Sidechain-Hochpass BUS_SC_HPF */
  scHpf?: boolean;
}

export interface LimiterParams {
  /** dB */
  gain: number;
  /** dBFS */
  ceiling: number;
}

const coef = (seconds: number, sr: number) => Math.exp(-1 / Math.max(1, seconds * sr));
const lin = (db: number) => Math.pow(10, db / 20);

/** AUTO-Release: schneller Rücklauf nach kurzen Spitzen, langsamer nach Dauerkompression */
const AUTO_FAST = 0.1;
const AUTO_SLOW = 1.2;
/** So schnell "merkt" sich der langsame Zweig eine anhaltende Kompression */
const AUTO_MEMORY = 0.5;

/**
 * Stereo-gekoppelter Bus-Kompressor (Feed-Forward, Spitzenwert-Erkennung, weiches Knie).
 * Beide Kanäle bekommen dieselbe Regelung, damit das Stereobild nicht wandert.
 */
export class BusCompDsp {
  private threshold = -10;
  private ratio = 4;
  private att = 0;
  private rel = 0;
  private auto = true;
  private relFast = 0;
  private relSlow = 0;
  private memAtt = 0;
  private makeupTarget = 1;
  private makeup = 1;
  /** Pegelreduktion in dB: Hauptzweig und (bei AUTO) langsamer Zweig */
  private env = 0;
  private slow = 0;
  private mixTarget = 1;
  private mix = 1;
  private sc = false;
  /** Sidechain-Hochpass (Butterworth, 12 dB/Oktave), Zustand je Kanal */
  private scCoefs = new Float64Array(5);
  private scState = new Float64Array(8);

  constructor(private sr: number) {
    this.relFast = coef(AUTO_FAST, sr);
    this.relSlow = coef(AUTO_SLOW, sr);
    this.memAtt = coef(AUTO_MEMORY, sr);
    // Butterworth-Güte in dB wie BUTTERWORTH_Q_DB in masteringdsp.ts
    biquadCoefs({ type: 'highpass', frequency: BUS_SC_HPF, Q: -3.010299956639812, gain: 0 }, sr, this.scCoefs);
  }

  set(p: BusCompParams): void {
    this.threshold = p.threshold;
    this.ratio = p.ratio;
    this.att = coef(p.attack / 1000, this.sr);
    this.auto = p.release === 0;
    this.rel = this.auto ? this.relFast : coef(p.release, this.sr);
    this.makeupTarget = lin(p.makeup);
    this.mixTarget = (p.mix ?? 100) / 100;
    const sc = p.scHpf === true;
    if (sc && !this.sc) this.scState.fill(0);
    this.sc = sc;
  }

  reset(): void {
    this.env = 0;
    this.slow = 0;
    this.makeup = this.makeupTarget;
    this.mix = this.mixTarget;
    this.scState.fill(0);
  }

  /** Verarbeitet n Samples an Ort und Stelle (r darf dasselbe Array wie l sein). Liefert die größte GR in dB. */
  process(l: Float32Array, r: Float32Array, n = l.length): number {
    const { threshold, ratio, att, rel, auto, relSlow, memAtt } = this;
    let env = this.env;
    let slow = this.slow;
    let mk = this.makeup;
    const mkStep = (this.makeupTarget - mk) / n;
    let mx = this.mix;
    const mxStep = (this.mixTarget - mx) / n;
    const parallel = mx !== 1 || mxStep !== 0;
    const { sc, scCoefs: c, scState: st } = this;
    let maxGr = 0;
    for (let i = 0; i < n; i++) {
      let peak: number;
      if (sc) {
        // Erkennung auf dem Hochpass-gefilterten Signal (Direktform I, Zustand je Kanal)
        let yl = c[0] * l[i] + c[1] * st[0] + c[2] * st[1] - c[3] * st[2] - c[4] * st[3];
        if (yl < 1e-25 && yl > -1e-25) yl = 0;
        st[1] = st[0];
        st[0] = l[i];
        st[3] = st[2];
        st[2] = yl;
        let yr = c[0] * r[i] + c[1] * st[4] + c[2] * st[5] - c[3] * st[6] - c[4] * st[7];
        if (yr < 1e-25 && yr > -1e-25) yr = 0;
        st[5] = st[4];
        st[4] = r[i];
        st[7] = st[6];
        st[6] = yr;
        peak = Math.max(Math.abs(yl), Math.abs(yr));
      } else peak = Math.max(Math.abs(l[i]), Math.abs(r[i]));
      const inDb = peak > 1e-6 ? 20 * Math.log10(peak) : -120;
      const target = inDb > threshold - BUS_KNEE_DB ? busReductionDb(threshold, ratio, inDb) : 0;
      env = target > env ? target + (env - target) * att : target + (env - target) * rel;
      let gr = env;
      if (auto) {
        slow = env > slow ? env + (slow - env) * memAtt : env + (slow - env) * relSlow;
        if (slow > gr) gr = slow;
      }
      if (gr > maxGr) maxGr = gr;
      mk += mkStep;
      let g = Math.pow(10, -gr / 20) * mk;
      if (parallel) {
        mx += mxStep;
        g = g * mx + (1 - mx);
      }
      l[i] *= g;
      if (r !== l) r[i] *= g;
    }
    this.env = env;
    this.slow = slow;
    this.makeup = this.makeupTarget;
    this.mix = this.mixTarget;
    return maxGr;
  }
}

/**
 * Koeffizienten für die Zwischenwerte bei 1/4, 2/4 und 3/4 zwischen zwei Samples: gefenstertes
 * Sinc über 2 × LIMIT_TP_DELAY Samples (Hann-Fenster). Je Zeile 8 Werte für x[m-3] … x[m+4].
 */
export const TP_TAPS: Float64Array[] = [0.25, 0.5, 0.75].map((f) => {
  const w = 2 * LIMIT_TP_DELAY;
  const row = new Float64Array(w);
  let sum = 0;
  for (let j = 0; j < w; j++) {
    const u = j - (LIMIT_TP_DELAY - 1) - f;
    const sinc = u === 0 ? 1 : Math.sin(Math.PI * u) / (Math.PI * u);
    const win = 0.5 + 0.5 * Math.cos((Math.PI * u) / (LIMIT_TP_DELAY + 0.5));
    row[j] = sinc * win;
    sum += row[j];
  }
  return row.map((v) => v / sum);
});

/**
 * Brickwall-Limiter mit Vorausschau und True-Peak-Erkennung: Der Ausgang ist um die Vorausschau verzögert, die Regelung
 * sieht jede Spitze also kommen und ist rechtzeitig unten. Gleitendes Minimum + gleitender
 * Mittelwert über dieselbe Länge garantieren, dass keine Spitze über die Decke kommt; die
 * Rücklaufzeit glättet nur nach oben. Ganz am Ende schneidet ein Clipper ab, was die
 * Rechengenauigkeit noch durchlässt.
 */
export class LimiterDsp {
  readonly latency: number;
  private len: number;
  private dl: Float32Array;
  private dr: Float32Array;
  /** Gleitendes Minimum: Ringpuffer (Wert, Zeitpunkt) */
  private qv: Float64Array;
  private qt: Float64Array;
  private qHead = 0;
  private qSize = 0;
  /** Gleitender Mittelwert */
  private hb: Float64Array;
  private sum = 0;
  private g = 1;
  private t = 0;
  private rel: number;
  private gainTarget = 1;
  private gain = 1;
  private ceil = lin(-0.3);
  /** Letzte 2 × LIMIT_TP_DELAY Eingangssamples je Kanal (Ringpuffer) für die Zwischenwerte */
  private hl = new Float64Array(2 * LIMIT_TP_DELAY);
  private hr = new Float64Array(2 * LIMIT_TP_DELAY);
  private hPos = 0;

  constructor(sr: number) {
    this.len = Math.max(1, Math.round(LIMIT_LOOKAHEAD * sr));
    this.latency = this.len - 1 + LIMIT_TP_DELAY;
    this.dl = new Float32Array(this.len);
    this.dr = new Float32Array(this.len);
    this.qv = new Float64Array(this.len + 1);
    this.qt = new Float64Array(this.len + 1);
    this.hb = new Float64Array(this.len).fill(1);
    this.sum = this.len;
    this.rel = coef(LIMIT_RELEASE, sr);
  }

  set(p: LimiterParams): void {
    this.gainTarget = lin(p.gain);
    this.ceil = lin(p.ceiling);
  }

  reset(): void {
    this.dl.fill(0);
    this.dr.fill(0);
    this.hl.fill(0);
    this.hr.fill(0);
    this.hPos = 0;
    this.hb.fill(1);
    this.sum = this.len;
    this.qSize = 0;
    this.g = 1;
    this.gain = this.gainTarget;
  }

  /** Verarbeitet n Samples an Ort und Stelle. Liefert die größte Pegelreduktion in dB. */
  process(l: Float32Array, r: Float32Array, n = l.length): number {
    const { len, dl, dr, qv, qt, hb, rel, ceil, hl, hr } = this;
    const cap = len + 1;
    const hw = hl.length;
    const [t1, t2, t3] = TP_TAPS;
    let { qHead, qSize, sum, g, t, hPos } = this;
    let gn = this.gain;
    const gStep = (this.gainTarget - gn) / n;
    let minG = 1;
    for (let i = 0; i < n; i++, t++) {
      gn += gStep;
      // Eingang in den Verlauf; weiter verarbeitet wird das Sample von vor LIMIT_TP_DELAY Schritten,
      // damit die Zwischenwerte bis dorthin (und ein Stück dahinter) schon berechenbar sind
      hl[hPos] = l[i] * gn;
      hr[hPos] = r[i] * gn;
      hPos = (hPos + 1) % hw;
      // hPos zeigt jetzt auf das älteste Sample: x[m-3] … x[m+4] mit m = hPos + 3
      const xl = hl[(hPos + LIMIT_TP_DELAY - 1) % hw];
      const xr = hr[(hPos + LIMIT_TP_DELAY - 1) % hw];
      let peak = Math.max(Math.abs(xl), Math.abs(xr));
      for (let ch = 0; ch < 2; ch++) {
        const h = ch ? hr : hl;
        let a = 0, b = 0, c = 0;
        for (let j = 0; j < hw; j++) {
          const v = h[(hPos + j) % hw];
          a += v * t1[j];
          b += v * t2[j];
          c += v * t3[j];
        }
        peak = Math.max(peak, Math.abs(a), Math.abs(b), Math.abs(c));
      }
      const req = peak > ceil ? ceil / peak : 1;
      // Gleitendes Minimum der benötigten Verstärkung über die letzten len Samples
      while (qSize > 0 && qv[(qHead + qSize - 1) % cap] >= req) qSize--;
      qv[(qHead + qSize) % cap] = req;
      qt[(qHead + qSize) % cap] = t;
      qSize++;
      while (qt[qHead] <= t - len) {
        qHead = (qHead + 1) % cap;
        qSize--;
      }
      const h = qv[qHead];
      // Gleitender Mittelwert derselben Länge: weicher Einsatz, trotzdem rechtzeitig unten
      const k = t % len;
      sum += h - hb[k];
      hb[k] = h;
      const s = sum / len;
      g = s < g ? s : s + (g - s) * rel;
      if (g < minG) minG = g;
      // Audio um len - 1 Samples verzögern
      dl[k] = xl;
      dr[k] = xr;
      const j = (t + 1) % len;
      let yl = dl[j] * g;
      let yr = dr[j] * g;
      if (yl > ceil) yl = ceil;
      else if (yl < -ceil) yl = -ceil;
      if (yr > ceil) yr = ceil;
      else if (yr < -ceil) yr = -ceil;
      l[i] = yl;
      if (r !== l) r[i] = yr;
    }
    // Rundungsfehler der laufenden Summe gelegentlich verwerfen
    if (t > 1 << 20) {
      t %= len;
      sum = hb.reduce((a, b) => a + b, 0);
      // Zeitstempel im Minimum-Puffer mitverschieben
      const shift = this.t + n - t;
      for (let q = 0; q < qSize; q++) qt[(qHead + q) % cap] -= shift;
    }
    this.hPos = hPos;
    this.qHead = qHead;
    this.qSize = qSize;
    this.sum = sum;
    this.g = g;
    this.t = t;
    this.gain = this.gainTarget;
    return minG < 1 ? -20 * Math.log10(minG) : 0;
  }
}
