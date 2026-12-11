// Rauschentfernung (DENOISER) für leise, nah aufgenommene Stimmen mit günstigen Mikros. Läuft im
// DSP-Worklet (audio/dsp-worklet.ts), live und beim Export; hier ohne Web Audio, damit testbar.
// Die Desktop-App rechnet dasselbe in Rust (src-tauri/src/audio/denoise.rs, bitgleich).
//
// Spektrale Rauschunterdrückung, wie man sie aus Restaurations-Tools kennt:
// 1. STFT: 1024er-Fenster (Wurzel-Hann), alle 256 Samples ein neuer Rahmen (75 % Überlappung).
//    Beide Kanäle laufen gemeinsam durch EINE komplexe FFT (links = Real-, rechts = Imaginärteil),
//    weil beide Seiten dieselbe Verstärkung je Frequenz bekommen (Stereobild bleibt stehen).
// 2. Rauschbild je Frequenz: entweder gelernt (LEARN über eine Pause, 48 Bänder, in den Reglern
//    gespeichert) oder automatisch nachgeführt (Minimum-Verfolgung, AUTO).
// 3. Verstärkung je Frequenz nach Ephraim/Malah "decision directed" (Wiener-Regel mit geglättetem
//    A-priori-SNR). Das ist der wichtigste Trick gegen "musical noise" (zwitschernde Reste):
//    Einzelne Rauschspitzen lassen die Verstärkung kaum aufspringen. Dazu Glättung über
//    Nachbarfrequenzen und über die Zeit (SMOOTH) und eine weiche Untergrenze (REDUCTION): Der Rest
//    des Rauschens bleibt als leiser, gleichmäßiger Teppich statt als Geblubber.
// 4. LISTEN NOISE gibt aus, was entfernt wird (zum Einstellen: dort darf keine Stimme zu hören sein).
//
// Laufzeit fest DENOISE_LATENCY Samples (ein Fenster), der Laufzeitausgleich gleicht sie aus.

export const DN_N = 1024;
export const DN_HOP = 256;
export const DENOISE_LATENCY = DN_N;
/** Bänder des gespeicherten Rauschbilds */
export const DN_BANDS = 48;
const BINS = DN_N / 2 + 1;
const LOG2N = 10;

/** Untere Grenze der Bänder in FFT-Bins (letzter Eintrag = BINS): unten einzelne Bins, oben breiter */
export function bandEdges(): number[] {
  const e = [0];
  for (let k = 1; k < DN_BANDS; k++) e.push(Math.max(e[k - 1] + 1, Math.round(Math.pow(BINS, k / DN_BANDS))));
  e.push(BINS);
  return e;
}

/** Mittenfrequenz eines Bands in Hz (für die Anzeige) */
export function bandHz(k: number, sr: number): number {
  const e = bandEdges();
  return (((e[k] + e[k + 1] - 1) / 2) * sr) / DN_N;
}

/** Schlüssel der Regler, in denen das Rauschbild steckt (dB je Band) */
export const profileKey = (k: number) => `n${k}`;

/** Gelerntes Rauschbild aus den Reglern (null = keins) */
export function profileOf(p: Record<string, number>): number[] | null {
  if (!(p.prof >= 0.5)) return null;
  const out: number[] = [];
  for (let k = 0; k < DN_BANDS; k++) out.push(p[profileKey(k)] ?? -120);
  return out;
}

export interface DenoiseParams {
  reduce?: number;
  thresh?: number;
  smooth?: number;
  mode?: number;
  listen?: number;
  learn?: number;
  prof?: number;
  [k: string]: number | undefined;
}

const jsRound = (x: number) => Math.round(x);
/** Grundüberschätzung des Rauschens (dB): einzelne Rauschspitzen sollen nicht durchkommen */
const THRESH_BIAS = 3;
/** Die Minimum-Verfolgung liegt unter dem Mittel des Rauschens: Ausgleich (Faktor) */
const AUTO_BIAS = 2;
/** Glättung der Leistung für die Minimum-Verfolgung (je Rahmen) */
const AUTO_SMOOTH = 0.9;
/** Rahmen je Unterfenster und Zahl der Unterfenster (8 × 28 × 256 Samples ≈ 1,2 s bei 48 kHz) */
const AUTO_SUB = 28;
const AUTO_WINDOWS = 8;

export class DenoiseDsp {
  // Parameter
  private floor = 0.18;
  private thrF = 1;
  private alphaDd = 0.95;
  private rel = 0.5;
  private fsmooth = 0.25;
  private useProfile = false;
  private listen = false;
  private learning = false;
  // Rauschbild
  private hasProfile = false;
  private profPow = new Float64Array(BINS);
  /** Zuletzt aus den Reglern gelesenes Rauschbild: nur eine Änderung dort gilt (siehe set) */
  private paramProf: number[] | null = null;
  private learned: number[] | null = null;
  private accSum = new Float64Array(BINS);
  private accN = 0;
  // Zuordnung Bin → Band (lineare Interpolation in dB zwischen Bandmitten)
  private binLo = new Int32Array(BINS);
  private binFrac = new Float64Array(BINS);
  private edges = bandEdges();
  // Automatische Rauschschätzung
  private smoothP = new Float64Array(BINS);
  private est = new Float64Array(BINS);
  private subMin = new Float64Array(BINS * AUTO_WINDOWS);
  private curMin = new Float64Array(BINS);
  private subCount = 0;
  private fresh = true;
  /** Energie des laufenden Hops und wie viele Hops in Folge Signal hatten (ganzes Fenster = echtes Signal) */
  private hopE = 0;
  private loudRun = 0;
  // Zustand der Verstärkung
  private prevS = new Float64Array(BINS);
  private gain = new Float64Array(BINS);
  private gsm = new Float64Array(BINS);
  private pw = new Float64Array(BINS);
  // STFT
  private win = new Float64Array(DN_N);
  private inL = new Float64Array(DN_N);
  private inR = new Float64Array(DN_N);
  private outL = new Float64Array(DN_N);
  private outR = new Float64Array(DN_N);
  private re = new Float64Array(DN_N);
  private im = new Float64Array(DN_N);
  private cos = new Float64Array(DN_N / 2);
  private sin = new Float64Array(DN_N / 2);
  private rev = new Int32Array(DN_N);
  private pos = 0;
  private count = 0;
  private gr = 0;

  constructor(private sr: number) {
    for (let i = 0; i < DN_N; i++) {
      // Wurzel-Hann für Analyse und Synthese; Summe der Hann-Fenster bei 75 % Überlappung = 2
      this.win[i] = Math.sqrt(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / DN_N));
    }
    for (let i = 0; i < DN_N / 2; i++) {
      this.cos[i] = Math.cos((2 * Math.PI * i) / DN_N);
      this.sin[i] = Math.sin((2 * Math.PI * i) / DN_N);
    }
    for (let i = 0; i < DN_N; i++) {
      let r = 0;
      for (let b = 0; b < LOG2N; b++) r |= ((i >> b) & 1) << (LOG2N - 1 - b);
      this.rev[i] = r;
    }
    const e = this.edges;
    const c = (k: number) => (e[k] + e[k + 1] - 1) / 2;
    for (let b = 0; b < BINS; b++) {
      let k = 0;
      while (k < DN_BANDS - 1 && c(k + 1) <= b) k++;
      if (k >= DN_BANDS - 1) {
        this.binLo[b] = DN_BANDS - 2;
        this.binFrac[b] = 1;
      } else {
        this.binLo[b] = k;
        this.binFrac[b] = Math.min(1, Math.max(0, (b - c(k)) / (c(k + 1) - c(k))));
      }
    }
    this.reset();
  }

  set(p: DenoiseParams): void {
    const reduce = p.reduce ?? 15;
    const smooth = Math.min(1, Math.max(0, (p.smooth ?? 50) / 100));
    this.floor = Math.pow(10, -reduce / 20);
    this.thrF = Math.pow(10, ((p.thresh ?? 0) + THRESH_BIAS) / 10);
    this.alphaDd = 0.9 + 0.08 * smooth;
    // Rücklauf der Verstärkung: 10 … 150 ms
    const tau = 0.01 * Math.pow(15, smooth);
    this.rel = Math.exp(-DN_HOP / (tau * this.sr));
    this.fsmooth = 0.5 * smooth;
    this.useProfile = (p.mode ?? 0) >= 0.5;
    this.listen = (p.listen ?? 0) >= 0.5;
    const learn = (p.learn ?? 0) >= 0.5;
    if (learn && !this.learning) {
      this.accSum.fill(0);
      this.accN = 0;
    } else if (!learn && this.learning) this.finishLearn();
    this.learning = learn;
    // Rauschbild aus den Reglern nur übernehmen, wenn es sich dort geändert hat: Direkt nach LEARN
    // gilt das frisch gelernte, auch wenn die Oberfläche es noch nicht zurückgeschrieben hat.
    const prof = profileOf(p as Record<string, number>);
    const same = prof === null ? this.paramProf === null : this.paramProf !== null && prof.every((v, k) => v === this.paramProf![k]);
    if (!same) {
      this.paramProf = prof;
      if (prof) this.loadProfile(prof);
      else this.hasProfile = false;
    }
  }

  private loadProfile(db: readonly number[]): void {
    for (let b = 0; b < BINS; b++) {
      const k = this.binLo[b];
      const d = db[k] + (db[k + 1] - db[k]) * this.binFrac[b];
      this.profPow[b] = Math.pow(10, d / 10);
    }
    this.hasProfile = true;
  }

  private finishLearn(): void {
    if (this.accN < 4) return;
    const e = this.edges;
    const db: number[] = [];
    for (let k = 0; k < DN_BANDS; k++) {
      let s = 0;
      for (let b = e[k]; b < e[k + 1]; b++) s += this.accSum[b];
      const mean = s / ((e[k + 1] - e[k]) * this.accN);
      db.push(jsRound(Math.max(-150, 10 * Math.log10(Math.max(mean, 1e-15))) * 10) / 10);
    }
    this.loadProfile(db);
    this.learned = db;
  }

  /** Frisch gelerntes Rauschbild (dB je Band), einmal abholbar */
  takeLearned(): number[] | null {
    const l = this.learned;
    this.learned = null;
    return l;
  }

  reset(): void {
    this.inL.fill(0);
    this.inR.fill(0);
    this.outL.fill(0);
    this.outR.fill(0);
    this.prevS.fill(0);
    this.gsm.fill(1);
    this.smoothP.fill(0);
    this.est.fill(0);
    this.subMin.fill(Infinity);
    this.curMin.fill(Infinity);
    this.subCount = 0;
    this.fresh = true;
    this.hopE = 0;
    this.loudRun = 0;
    this.pos = 0;
    this.count = 0;
    this.gr = 0;
    // Lern-Summen bleiben: Nach dem Stoppen ruht das Modul (reset), LEARN wird oft erst danach beendet
  }

  /** Rechnet an Ort und Stelle (r === l: Mono). Liefert die Rauschabsenkung des letzten Rahmens (dB). */
  process(l: Float32Array, r: Float32Array, n: number): number {
    const mono = l === r;
    const { inL, inR, outL, outR } = this;
    for (let i = 0; i < n; i++) {
      const p = this.pos;
      const xl = l[i];
      const xr = mono ? xl : r[i];
      inL[p] = xl;
      inR[p] = xr;
      this.hopE += xl * xl + xr * xr;
      l[i] = outL[p];
      if (!mono) r[i] = outR[p];
      outL[p] = 0;
      outR[p] = 0;
      this.pos = p + 1 === DN_N ? 0 : p + 1;
      if (++this.count === DN_HOP) {
        this.count = 0;
        this.loudRun = this.hopE > 1e-12 ? this.loudRun + 1 : 0;
        this.hopE = 0;
        this.frame();
      }
    }
    return this.gr;
  }

  /** Minimum-Verfolgung je Frequenz in Unterfenstern zu AUTO_SUB Rahmen */
  private track(): void {
    const { pw, smoothP, est, subMin, curMin } = this;
    const fresh = this.fresh;
    this.fresh = false;
    for (let k = 0; k < BINS; k++) {
      const s = fresh ? pw[k] : AUTO_SMOOTH * smoothP[k] + (1 - AUTO_SMOOTH) * pw[k];
      smoothP[k] = s;
      const c = fresh || s < curMin[k] ? s : curMin[k];
      curMin[k] = c;
      let m = c;
      for (let j = 0, o = k; j < AUTO_WINDOWS; j++, o += BINS) if (subMin[o] < m) m = subMin[o];
      est[k] = m;
    }
    if (++this.subCount === AUTO_SUB) {
      // Unterfenster voll: in den Ring, neues beginnen
      this.subCount = 0;
      subMin.copyWithin(BINS, 0, BINS * (AUTO_WINDOWS - 1));
      subMin.set(curMin, 0);
      curMin.fill(Infinity);
    }
  }

  private fft(inverse: boolean): void {
    const { re, im, rev, cos, sin } = this;
    for (let i = 0; i < DN_N; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i];
        re[i] = re[j];
        re[j] = t;
        t = im[i];
        im[i] = im[j];
        im[j] = t;
      }
    }
    const sgn = inverse ? 1 : -1;
    for (let size = 2; size <= DN_N; size <<= 1) {
      const half = size >> 1;
      const step = DN_N / size;
      for (let s = 0; s < DN_N; s += size) {
        for (let j = 0; j < half; j++) {
          const wr = cos[j * step];
          const wi = sgn * sin[j * step];
          const a = s + j;
          const b = a + half;
          const tr = re[b] * wr - im[b] * wi;
          const ti = re[b] * wi + im[b] * wr;
          re[b] = re[a] - tr;
          im[b] = im[a] - ti;
          re[a] += tr;
          im[a] += ti;
        }
      }
    }
  }

  private frame(): void {
    const { re, im, win, inL, inR, pw, gain, gsm, prevS, est, profPow } = this;
    // Ältestes Sample steht bei pos
    for (let j = 0, q = this.pos; j < DN_N; j++) {
      re[j] = inL[q] * win[j];
      im[j] = inR[q] * win[j];
      q = q + 1 === DN_N ? 0 : q + 1;
    }
    this.fft(false);
    // Leistung je Frequenz, Mittel aus links und rechts, normiert auf Leistung je Sample
    const norm = 1 / (DN_N / 2);
    let ein = 0;
    for (let k = 0; k < BINS; k++) {
      const m = k === 0 ? 0 : DN_N - k;
      const a = re[k] * re[k] + im[k] * im[k];
      const b = re[m] * re[m] + im[m] * im[m];
      const p = (a + b) * 0.25 * norm;
      pw[k] = p;
      ein += p;
    }
    // Automatische Schätzung (läuft immer mit, damit der Wechsel nahtlos ist): Minimum der
    // geglätteten Leistung über die letzten ~1,2 s (Martin, "minimum statistics", vereinfacht).
    // Digitale Stille (gestoppter Transport) zählt nicht.
    if (this.loudRun >= DN_N / DN_HOP) this.track();
    let eout = 0;
    if (this.learning) {
      // Lernen: unverändert durchlassen, nur Frames mit Signal zählen (digitale Stille ist kein Rauschen)
      if (this.loudRun >= DN_N / DN_HOP) {
        for (let k = 0; k < BINS; k++) this.accSum[k] += pw[k];
        this.accN++;
      }
      gsm.fill(1);
      eout = ein;
    } else {
      const prof = this.useProfile && this.hasProfile;
      const ad = this.alphaDd;
      for (let k = 0; k < BINS; k++) {
        const nz = Math.max((prof ? profPow[k] : est[k] * AUTO_BIAS) * this.thrF, 1e-20);
        const gamma = pw[k] / nz;
        const xi = (ad * prevS[k]) / nz + (1 - ad) * Math.max(gamma - 1, 0);
        const g = xi / (1 + xi);
        prevS[k] = g * g * pw[k];
        gain[k] = g;
      }
      const w = this.fsmooth;
      const fl = this.floor;
      const rel = this.rel;
      let prev = gain[0];
      for (let k = 0; k < BINS; k++) {
        const g = gain[k];
        const next = k + 1 < BINS ? gain[k + 1] : g;
        const gs = (1 - w) * g + w * (0.25 * prev + 0.5 * g + 0.25 * next);
        prev = g;
        const gf = fl + (1 - fl) * gs;
        const s = gf > gsm[k] ? gf : gf + (gsm[k] - gf) * rel;
        gsm[k] = s;
        eout += s * s * pw[k];
      }
    }
    this.gr = ein > 1e-12 && eout > 0 ? Math.min(80, 10 * Math.log10(ein / eout)) : 0;
    // Verstärkung anwenden (symmetrisch: k und N-k)
    const listen = this.listen && !this.learning;
    for (let k = 0; k < BINS; k++) {
      const g = listen ? 1 - gsm[k] : gsm[k];
      re[k] *= g;
      im[k] *= g;
      if (k > 0 && k < DN_N / 2) {
        re[DN_N - k] *= g;
        im[DN_N - k] *= g;
      }
    }
    this.fft(true);
    // Synthese: Fenster, 1/N der inversen FFT und 1/2 der Fenstersumme
    const sc = 0.5 / DN_N;
    const { outL, outR } = this;
    for (let j = 0, q = this.pos; j < DN_N; j++) {
      const w = win[j] * sc;
      outL[q] += re[j] * w;
      outR[q] += im[j] * w;
      q = q + 1 === DN_N ? 0 : q + 1;
    }
  }
}
