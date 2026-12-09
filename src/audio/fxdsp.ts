// Signalverarbeitung der Dynamik-Module im FX-Rack (OPTO, FET, DE-ESSER, GATE), Sample für Sample.
// Läuft im AudioWorklet (audio/dsp-worklet.ts), live und beim Export; hier ohne Web Audio, damit
// testbar. Jede Klasse hat dieselbe Form wie die Master-DSP: set(params), reset(), process(l, r, n)
// verarbeitet an Ort und Stelle und liefert die größte Pegelreduktion des Blocks in dB.
//
// Die Reglerwerte kommen als FxUnit.params (Schlüssel siehe fx/opto.ts usw.).

export type FxParams = Record<string, number>;

const coef = (seconds: number, sr: number) => Math.exp(-1 / Math.max(1, seconds * sr));
const lin = (db: number) => Math.pow(10, db / 20);
const toDb = (x: number) => (x > 1e-6 ? 20 * Math.log10(x) : -120);

/** Pegelreduktion (dB) eines Kompressors mit weichem Knie der Breite knee dB. */
export function kneeReduction(overDb: number, ratio: number, knee: number): number {
  const s = 1 - 1 / ratio;
  if (knee > 0 && overDb > -knee / 2 && overDb < knee / 2) {
    const x = overDb + knee / 2;
    return (s * x * x) / (2 * knee);
  }
  return overDb <= 0 ? 0 : s * overDb;
}

/** RBJ-Hochpass 2. Ordnung, Direktform I. Ein Zustand pro Kanal. */
export class Highpass {
  private b0 = 1;
  private b1 = 0;
  private b2 = 0;
  private a1 = 0;
  private a2 = 0;
  private x1 = [0, 0];
  private x2 = [0, 0];
  private y1 = [0, 0];
  private y2 = [0, 0];

  constructor(private sr: number) {}

  set(freq: number, q = Math.SQRT1_2): void {
    const f = Math.min(freq, this.sr * 0.45);
    const w = (2 * Math.PI * f) / this.sr;
    const alpha = Math.sin(w) / (2 * q);
    const c = Math.cos(w);
    const a0 = 1 + alpha;
    this.b0 = (1 + c) / 2 / a0;
    this.b1 = -(1 + c) / a0;
    this.b2 = this.b0;
    this.a1 = (-2 * c) / a0;
    this.a2 = (1 - alpha) / a0;
  }

  reset(): void {
    this.x1 = [0, 0];
    this.x2 = [0, 0];
    this.y1 = [0, 0];
    this.y2 = [0, 0];
  }

  /** Ein Sample von Kanal ch (0/1) */
  tick(x: number, ch: number): number {
    const y = this.b0 * x + this.b1 * this.x1[ch] + this.b2 * this.x2[ch] - this.a1 * this.y1[ch] - this.a2 * this.y2[ch];
    this.x2[ch] = this.x1[ch];
    this.x1[ch] = x;
    this.y2[ch] = this.y1[ch];
    // Denormale vermeiden
    this.y1[ch] = Math.abs(y) < 1e-20 ? 0 : y;
    return y;
  }
}

// ---------- OPTO: Opto-Kompressor mit Lichtzelle ----------

/** Einsatzschwelle (dBFS) für PEAK REDUCTION 0…100: zugedreht greift er praktisch nicht. */
export function optoThreshold(peak: number): number {
  return -peak * 0.5;
}

export const OPTO_ATTACK = 0.01;
export const OPTO_RELEASE_FAST = 0.06;
/** Langsamer Teil der Lichtzelle: lädt sich bei anhaltender Kompression auf, gibt dann träge frei */
export const OPTO_MEMORY = 0.9;
export const OPTO_RELEASE_SLOW = 2.5;

/**
 * Opto-Kompressor: Die Regelung folgt einer Lichtzelle. Ansprechen ~10 ms, Freigabe zweistufig:
 * etwa die Hälfte in ~60 ms, der Rest je nach Dauer der Kompression über Sekunden. Weiches Knie,
 * COMP ≈ 3:1, LIMIT ≈ 12:1. Die Röhren-Ausgangsstufe rundet Spitzen sanft ab.
 */
export class OptoDsp {
  private thr = -15;
  private ratio = 3;
  private knee = 12;
  private gainTarget = 1;
  private gain = 1;
  private lvl = 0;
  private fast = 0;
  private slow = 0;
  private lvlCoef: number;
  private att: number;
  private relFast: number;
  private memAtt: number;
  private relSlow: number;

  constructor(sr: number) {
    this.lvlCoef = coef(0.004, sr);
    this.att = coef(OPTO_ATTACK, sr);
    this.relFast = coef(OPTO_RELEASE_FAST, sr);
    this.memAtt = coef(OPTO_MEMORY, sr);
    this.relSlow = coef(OPTO_RELEASE_SLOW, sr);
  }

  set(p: FxParams): void {
    this.thr = optoThreshold(p.peak ?? 50);
    const limit = Math.round(p.mode ?? 0) === 1;
    this.ratio = limit ? 12 : 3;
    this.knee = limit ? 6 : 12;
    this.gainTarget = lin(p.gain ?? 0);
  }

  reset(): void {
    this.lvl = 0;
    this.fast = 0;
    this.slow = 0;
    this.gain = this.gainTarget;
  }

  process(l: Float32Array, r: Float32Array, n = l.length): number {
    const { thr, ratio, knee, lvlCoef, att, relFast, memAtt, relSlow } = this;
    let { lvl, fast, slow, gain } = this;
    const gStep = (this.gainTarget - gain) / n;
    let maxGr = 0;
    for (let i = 0; i < n; i++) {
      // Mittlerer Pegel (quadratisch gemittelt, kurz): die Zelle reagiert auf Energie, nicht auf jede Spitze
      const a = Math.max(Math.abs(l[i]), Math.abs(r[i]));
      lvl = a * a + (lvl - a * a) * lvlCoef;
      const target = kneeReduction(10 * Math.log10(lvl + 1e-12) - thr, ratio, knee);
      fast = target > fast ? target + (fast - target) * att : target + (fast - target) * relFast;
      // Gedächtnis: lädt auf die Hälfte der aktuellen GR, gibt langsam frei
      const half = fast * 0.5;
      slow = half > slow ? half + (slow - half) * memAtt : half + (slow - half) * relSlow;
      const gr = fast > slow ? fast : slow;
      if (gr > maxGr) maxGr = gr;
      gain += gStep;
      const g = Math.pow(10, -gr / 20) * gain;
      // Röhren-Ausgangsstufe: sehr sanfte Rundung großer Pegel
      const yl = l[i] * g;
      l[i] = yl / (1 + 0.06 * Math.abs(yl));
      if (r !== l) {
        const yr = r[i] * g;
        r[i] = yr / (1 + 0.06 * Math.abs(yr));
      }
    }
    this.lvl = lvl < 1e-20 ? 0 : lvl;
    this.fast = fast;
    this.slow = slow;
    this.gain = this.gainTarget;
    return maxGr;
  }
}

// ---------- FET: schneller Kompressor/Limiter mit Ratio-Tasten ----------

export const FET_RATIOS = [4, 8, 12, 20];
/** Index der Ratio-Taste "alle gedrückt" */
export const FET_ALL = 4;
/** Einsatzschwelle je Ratio-Taste (dBFS, vor INPUT). Höhere Ratios setzen etwas später ein. */
const FET_THRESH = [-16, -14, -12, -10, -15];

/** ATTACK-Knopf 1…7 → Ansprechzeit in s (7 = schnellste, wie am Original rechts herum schneller) */
export function fetAttack(knob: number): number {
  const n = (Math.min(7, Math.max(1, knob)) - 1) / 6;
  return 800e-6 * Math.pow(20 / 800, n);
}

/** RELEASE-Knopf 1…7 → Rücklaufzeit in s (7 = schnellste) */
export function fetRelease(knob: number): number {
  const n = (Math.min(7, Math.max(1, knob)) - 1) / 6;
  return 1.1 * Math.pow(0.05 / 1.1, n);
}

/** Statische Pegelreduktion des FET-Kompressors (dB) bei Pegel inDb hinter INPUT. */
export function fetReduction(ratioIndex: number, inDb: number): number {
  const all = ratioIndex === FET_ALL;
  const over = inDb - FET_THRESH[ratioIndex];
  if (!all) return kneeReduction(over, FET_RATIOS[ratioIndex], 2);
  // Alle Tasten: Kennlinie kippt über die Waagerechte, laute Spitzen werden leiser als leise
  if (over <= -3) return 0;
  if (over < 3) return 0.1 * (over + 3) * (over + 3);
  return Math.min(40, over * 1.2);
}

/**
 * FET-Kompressor: Spitzenwert-Regelung mit sehr kurzer Ansprechzeit (20–800 µs), Stereo
 * gekoppelt. INPUT fährt das Signal in die feste Schwelle, OUTPUT holt den Pegel zurück.
 * Die FET-Stufe färbt; bei "alle Tasten" deutlich, mit verlangsamtem Ansprechen und schnellerer
 * Freigabe (das typische Pumpen und Aufreißen der Transienten).
 */
export class FetDsp {
  private inTarget = 1;
  private inGain = 1;
  private outTarget = 1;
  private outGain = 1;
  private mixTarget = 1;
  private mix = 1;
  private ratio = 0;
  private att = 0;
  private rel = 0;
  private sat = 0.1;
  private env = 0;
  private dryL = new Float32Array(128);
  private dryR = new Float32Array(128);

  constructor(private sr: number) {}

  set(p: FxParams): void {
    this.inTarget = lin(p.input ?? 0);
    this.outTarget = lin(p.output ?? 0);
    this.mixTarget = Math.min(1, Math.max(0, (p.mix ?? 100) / 100));
    this.ratio = Math.min(FET_ALL, Math.max(0, Math.round(p.ratio ?? 0)));
    const all = this.ratio === FET_ALL;
    this.att = coef(fetAttack(p.attack ?? 4) * (all ? 2.5 : 1), this.sr);
    this.rel = coef(fetRelease(p.release ?? 4) * (all ? 0.6 : 1), this.sr);
    this.sat = all ? 0.45 : 0.08;
  }

  reset(): void {
    this.env = 0;
    this.inGain = this.inTarget;
    this.outGain = this.outTarget;
    this.mix = this.mixTarget;
  }

  process(l: Float32Array, r: Float32Array, n = l.length): number {
    if (this.dryL.length < n) {
      this.dryL = new Float32Array(n);
      this.dryR = new Float32Array(n);
    }
    const { att, rel, sat, ratio, dryL, dryR } = this;
    let { env, inGain, outGain, mix } = this;
    const inStep = (this.inTarget - inGain) / n;
    const outStep = (this.outTarget - outGain) / n;
    const mixStep = (this.mixTarget - mix) / n;
    const stereo = r !== l;
    let maxGr = 0;
    for (let i = 0; i < n; i++) {
      inGain += inStep;
      outGain += outStep;
      mix += mixStep;
      dryL[i] = l[i];
      dryR[i] = r[i];
      const xl = l[i] * inGain;
      const xr = r[i] * inGain;
      const target = fetReduction(ratio, toDb(Math.max(Math.abs(xl), Math.abs(xr))));
      env = target > env ? target + (env - target) * att : target + (env - target) * rel;
      if (env > maxGr) maxGr = env;
      const g = Math.pow(10, -env / 20);
      // FET-Färbung: wächst mit der Regelung
      const k = sat * (0.3 + Math.min(1, env / 12));
      let yl = xl * g;
      yl = (yl / (1 + k * Math.abs(yl))) * outGain;
      l[i] = dryL[i] * (1 - mix) + yl * mix;
      if (stereo) {
        let yr = xr * g;
        yr = (yr / (1 + k * Math.abs(yr))) * outGain;
        r[i] = dryR[i] * (1 - mix) + yr * mix;
      }
    }
    this.env = env;
    this.inGain = this.inTarget;
    this.outGain = this.outTarget;
    this.mix = this.mixTarget;
    return maxGr;
  }
}

// ---------- DE-ESSER ----------

const DEESS_RATIO = 5;

/**
 * De-Esser: Der Sidechain hört nur die Höhen ab FREQ (Hochpass 12 dB/Okt.). SPLIT senkt nur
 * dieses Band ab (Rest bleibt unberührt), WIDE das ganze Signal. RANGE begrenzt die Absenkung.
 * LISTEN gibt das Sidechain-Band aus, um die Zischlaute zu finden.
 */
export class DeEsserDsp {
  private hp: Highpass;
  private thr = -28;
  private range = 8;
  private split = true;
  private listen = false;
  private env = 0;
  private att: number;
  private rel: number;

  constructor(sr: number) {
    this.hp = new Highpass(sr);
    this.hp.set(6000);
    this.att = coef(0.0005, sr);
    this.rel = coef(0.06, sr);
  }

  set(p: FxParams): void {
    this.hp.set(p.freq ?? 6000);
    this.thr = p.thresh ?? -28;
    this.range = p.range ?? 8;
    this.split = Math.round(p.mode ?? 0) === 0;
    this.listen = Math.round(p.listen ?? 0) === 1;
  }

  reset(): void {
    this.hp.reset();
    this.env = 0;
  }

  process(l: Float32Array, r: Float32Array, n = l.length): number {
    const { hp, thr, range, split, listen, att, rel } = this;
    const stereo = r !== l;
    let env = this.env;
    let maxGr = 0;
    for (let i = 0; i < n; i++) {
      const hl = hp.tick(l[i], 0);
      const hr = stereo ? hp.tick(r[i], 1) : hl;
      const target = Math.min(range, kneeReduction(toDb(Math.max(Math.abs(hl), Math.abs(hr))) - thr, DEESS_RATIO, 3));
      env = target > env ? target + (env - target) * att : target + (env - target) * rel;
      if (env > maxGr) maxGr = env;
      if (listen) {
        l[i] = hl;
        if (stereo) r[i] = hr;
        continue;
      }
      const g = Math.pow(10, -env / 20);
      if (split) {
        // Tiefen (Signal minus Höhenband) bleiben, nur das Höhenband wird abgesenkt
        l[i] = l[i] - hl + hl * g;
        if (stereo) r[i] = r[i] - hr + hr * g;
      } else {
        l[i] *= g;
        if (stereo) r[i] *= g;
      }
    }
    this.env = env;
    return maxGr;
  }
}

// ---------- GATE ----------

/** Abstand zwischen Öffnen und Schließen (dB), damit das Gate an der Schwelle nicht flattert */
export const GATE_HYSTERESIS = 4;

/**
 * Noise Gate: öffnet, sobald der Schlüssel (Eingang durch KEY HPF) die Schwelle überschreitet,
 * hält HOLD lang offen und schließt dann mit RELEASE auf -RANGE dB. Bei RANGE 80 ist es ganz zu.
 */
export class GateDsp {
  private hp: Highpass;
  private thr = -40;
  private floor = lin(-40);
  private att = 0;
  private rel = 0;
  private holdLen = 0;
  private holdLeft = 0;
  private open = false;
  private env = 0;
  private g = 0;
  private envRel: number;

  constructor(private sr: number) {
    this.hp = new Highpass(sr);
    this.hp.set(20);
    this.envRel = coef(0.01, sr);
    this.g = this.floor;
  }

  set(p: FxParams): void {
    this.thr = p.thresh ?? -40;
    const range = p.range ?? 40;
    this.floor = range >= 80 ? 0 : lin(-range);
    // Zeiten = bis die Regelung praktisch am Ziel ist (Zeitkonstante = Zeit / 5, also ~99 %)
    this.att = coef((p.attack ?? 1) / 1000 / 5, this.sr);
    this.rel = coef((p.release ?? 150) / 1000 / 5, this.sr);
    this.holdLen = Math.round(((p.hold ?? 50) / 1000) * this.sr);
    this.hp.set(p.key ?? 20);
  }

  reset(): void {
    this.hp.reset();
    this.env = 0;
    this.open = false;
    this.holdLeft = 0;
    this.g = this.floor;
  }

  /** Liefert die größte Absenkung (dB, bei geschlossenem Gate höchstens 80). */
  process(l: Float32Array, r: Float32Array, n = l.length): number {
    const { hp, att, rel, floor, envRel, holdLen } = this;
    const stereo = r !== l;
    const openLvl = lin(this.thr);
    const closeLvl = lin(this.thr - GATE_HYSTERESIS);
    let { env, open, holdLeft, g } = this;
    let minG = 1;
    for (let i = 0; i < n; i++) {
      const k = hp.tick(stereo ? (l[i] + r[i]) * 0.5 : l[i], 0);
      const a = Math.abs(k);
      env = a > env ? a : a + (env - a) * envRel;
      if (env >= openLvl) {
        open = true;
        holdLeft = holdLen;
      } else if (open && env < closeLvl) {
        if (holdLeft > 0) holdLeft--;
        else open = false;
      }
      const target = open ? 1 : floor;
      g = target > g ? target + (g - target) * att : target + (g - target) * rel;
      if (g < minG) minG = g;
      l[i] *= g;
      if (stereo) r[i] *= g;
    }
    this.env = env < 1e-20 ? 0 : env;
    this.open = open;
    this.holdLeft = holdLeft;
    this.g = g;
    return Math.min(80, -toDb(minG));
  }
}

// ---------- Kanal-Kompressor (DYN-Sektion des Kanalzugs) ----------

/**
 * Kanal-Kompressor ohne Vorausschau: Feed-Forward, Spitzenwert-Erkennung, beide Kanäle gekoppelt,
 * weiches Knie (COMP_KNEE_DB). Ersetzt DynamicsCompressorNode, der in Chrome eine feste
 * Vorausschau von 6 ms hat und die Spur damit gegen alle anderen verschiebt. Der automatische
 * Pegelausgleich entspricht dem des alten Knotens (autoMakeupDb), damit Sessions gleich laut bleiben.
 * Mono-Spuren rechnen einkanalig (r === l).
 */
export class ChannelCompDsp {
  private threshold = -20;
  private ratio = 4;
  private att = 0;
  private rel = 0;
  private makeupTarget = 1;
  private makeup = 1;
  /** Pegelreduktion in dB */
  private env = 0;

  constructor(private sr: number) {}

  set(p: FxParams): void {
    this.threshold = p.threshold ?? -20;
    this.ratio = Math.max(1, p.ratio ?? 4);
    this.att = coef((p.attack ?? 3) / 1000, this.sr);
    this.rel = coef((p.release ?? 300) / 1000, this.sr);
    this.makeupTarget = lin((p.makeup ?? 0) + channelAutoMakeupDb(this.threshold, this.ratio));
  }

  reset(): void {
    this.env = 0;
    this.makeup = this.makeupTarget;
  }

  process(l: Float32Array, r: Float32Array, n = l.length): number {
    const { threshold, ratio, att, rel } = this;
    const floor = threshold - CHANNEL_KNEE_DB / 2;
    let env = this.env;
    let mk = this.makeup;
    const mkStep = (this.makeupTarget - mk) / n;
    const stereo = r !== l;
    let maxGr = 0;
    for (let i = 0; i < n; i++) {
      const a = Math.abs(l[i]);
      const peak = stereo ? Math.max(a, Math.abs(r[i])) : a;
      const inDb = toDb(peak);
      const target = inDb > floor ? kneeReduction(inDb - threshold, ratio, CHANNEL_KNEE_DB) : 0;
      env = target > env ? target + (env - target) * att : target + (env - target) * rel;
      if (env < 1e-9) env = 0;
      if (env > maxGr) maxGr = env;
      mk += mkStep;
      const g = env > 0 ? Math.pow(10, -env / 20) * mk : mk;
      l[i] *= g;
      if (stereo) r[i] *= g;
    }
    this.env = env;
    this.makeup = this.makeupTarget;
    return maxGr;
  }
}

/** Weiches Knie des Kanal-Kompressors in dB (wie COMP_KNEE_DB in comp.ts) */
const CHANNEL_KNEE_DB = 3;

/**
 * Automatischer Pegelausgleich wie bei DynamicsCompressorNode (Web-Audio-Spezifikation):
 * Reduktion bei 0 dBFS hoch 0,6. Gleich autoMakeupDb in comp.ts.
 */
export function channelAutoMakeupDb(threshold: number, ratio: number): number {
  return 0.6 * kneeReduction(-threshold, ratio, CHANNEL_KNEE_DB);
}
