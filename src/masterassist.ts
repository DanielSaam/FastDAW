// Mastering-Assistent: hört den Song einmal (Spektrum + Lautheit am Ausgang der Konsole) und schlägt
// EQ, Bus-Comp, Stereo und Limiter für das gewählte Lautheitsziel vor. Reine Rechnung ohne Audio:
// Die Konsole liefert die Messwerte, egal ob Browser- oder Rust-Engine.
//
// Der Vorschlag ist bewusst zurückhaltend (nur gut die Hälfte der gemessenen Abweichung, höchstens
// ±3 dB pro Band). Nochmal analysieren verfeinert ihn, weil dann die neue Stellung gemessen wird.
import type { LoudnessReadout } from './loudness';
import {
  BUS_THRESHOLD,
  LIMIT_GAIN,
  MASTER_EQ_BANDS,
  MASTER_EQ_GAIN,
  TRIM_RANGE,
  type MasterBus,
  type MasterSnapshot,
  loudnessTarget,
  takeSnapshot,
} from './master';
import type { PresetStyle } from './masterpresets';
import { SPEC_POINTS, SPEC_TILT, specFreq } from './spectrum';

/** Mindestens so lange (s) muss Musik laufen, damit ein Vorschlag Sinn ergibt */
export const ASSIST_MIN_S = 8;
/** Bänder unter dieser Lautheit (Momentary) zählen nicht (Stille, Pausen) */
const GATE_LUFS = -50;

/** Mittelt Spektren und Stereo-Korrelation während der Analyse (nur hörbare Abschnitte) */
export class AssistMeter {
  private power = new Float64Array(SPEC_POINTS);
  private frames = 0;
  private corr = 0;
  private corrN = 0;

  /** Ein Bild: Spektrum (dB je Stützstelle) und aktuelle Messwerte */
  add(spectrum: Float32Array | null, r: LoudnessReadout): void {
    if (!(r.momentary > GATE_LUFS)) return;
    if (spectrum && spectrum.length === SPEC_POINTS) {
      for (let i = 0; i < SPEC_POINTS; i++) this.power[i] += Math.pow(10, spectrum[i] / 10);
      this.frames++;
    }
    this.corr += r.correlation;
    this.corrN++;
  }

  get count(): number {
    return this.frames;
  }

  /** Mittleres Spektrum (dB je Stützstelle), null ohne Messung */
  spectrum(): Float32Array | null {
    if (!this.frames) return null;
    return Float32Array.from(this.power, (p) => 10 * Math.log10(p / this.frames + 1e-30));
  }

  correlation(): number {
    return this.corrN ? this.corr / this.corrN : 1;
  }
}

export interface AssistInput {
  /** Mittleres Spektrum am Ausgang (dB je Stützstelle, SPEC_POINTS Werte) */
  spectrum: Float32Array;
  loudness: LoudnessReadout;
  /** Mittlere Korrelation −1 … +1 */
  correlation: number;
  /** Stellung des Output-Faders (dB) */
  masterDb: number;
  style: PresetStyle;
}

export interface AssistResult {
  snap: MasterSnapshot;
  /** Was geändert wurde, für die Anzeige */
  notes: string[];
}

/** Bereich, an dem ein EQ-Band gemessen wird (Hz) */
function bandRange(i: number, f: number): [number, number] {
  const type = MASTER_EQ_BANDS[i].type;
  if (type === 'lowshelf') return [Math.max(30, f / 2), f * 1.5];
  if (type === 'highshelf') return [f * 0.8, Math.min(16000, f * 1.6)];
  return [f / 1.6, f * 1.6];
}

/**
 * Abweichung des Spektrums vom Referenzverlauf (dB) im Bereich [f0, f1]. Referenz: gleichmäßig um
 * SPEC_TILT dB/Oktave fallend, Bässe/Höhen nach Stil verschoben; Pegel über 100 Hz … 10 kHz angeglichen.
 */
export function spectrumDeviation(spec: Float32Array, style: PresetStyle): (f0: number, f1: number) => number {
  const ref = (f: number) => -SPEC_TILT * Math.log2(f / 1000) + (f < 150 ? style.low : 0) + (f > 7000 ? style.high : 0);
  const at = (i: number) => specFreq(i + 0.5);
  let off = 0;
  let n = 0;
  for (let i = 0; i < SPEC_POINTS; i++) {
    const f = at(i);
    if (f >= 100 && f <= 10000) {
      off += spec[i] - ref(f);
      n++;
    }
  }
  off = n ? off / n : 0;
  return (f0, f1) => {
    let d = 0;
    let k = 0;
    for (let i = 0; i < SPEC_POINTS; i++) {
      const f = at(i);
      if (f >= f0 && f <= f1) {
        d += spec[i] - ref(f) - off;
        k++;
      }
    }
    return k ? d / k : 0;
  };
}

const half = (v: number) => Math.round(v * 2) / 2;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const fmt = (v: number) => `${v > 0 ? '+' : v < 0 ? '−' : '±'}${Math.abs(v).toFixed(1).replace('.', ',')} dB`;

/** Vorschlag aus der Messung; m bleibt unverändert */
export function suggestMaster(m: MasterBus, a: AssistInput): AssistResult {
  const s = takeSnapshot(m);
  const notes: string[] = [];
  const target = loudnessTarget(m.target);
  const dev = spectrumDeviation(a.spectrum, a.style);

  // EQ: gut die Hälfte der Abweichung ausgleichen, höchstens ±3 dB je Durchgang
  s.eq.on = true;
  s.eq.bands.forEach((b, i) => {
    const [f0, f1] = bandRange(i, b.freq);
    const corr = clamp(half(-0.6 * dev(f0, f1)), -3, 3);
    const g = clamp(half(b.gain + corr), -MASTER_EQ_GAIN, MASTER_EQ_GAIN);
    if (g !== b.gain) notes.push(`${MASTER_EQ_BANDS[i].name} ${fmt(g - b.gain)}`);
    b.gain = g;
  });
  // Tiefbass-Rumpeln unter 35 Hz: Hochpass
  if (s.eq.hpf < 25 && dev(20, 35) > 4) {
    s.eq.hpf = 25;
    notes.push('HPF 25 Hz');
  }

  // Stereo: Phasenprobleme (geringe Korrelation) → schmaler, Bässe mono
  if (a.correlation < 0.25) {
    s.width.on = true;
    s.width.amount = Math.min(s.width.amount, 90);
    s.width.bassMono = Math.max(s.width.bassMono, 120);
    notes.push('Stereo schmaler, Bass mono');
  }

  // Bus-Comp: sanft, Einsatz kurz über dem mittleren Pegel am Comp-Eingang
  const I = a.loudness.integrated;
  const compIn = I - a.masterDb - (m.limiter.on ? m.limiter.gain : 0) - (m.comp.on ? m.comp.makeup : 0);
  const dynamic = a.loudness.lra > 8;
  s.comp.on = true;
  s.comp.ratio = 2;
  s.comp.attack = 30;
  s.comp.release = 0;
  s.comp.makeup = 0;
  s.comp.mix = 100;
  s.comp.scHpf = true;
  s.comp.threshold = Math.round(clamp(compIn + (dynamic ? 0 : 3), BUS_THRESHOLD.min, BUS_THRESHOLD.max));
  notes.push(`Comp 2:1 ab ${s.comp.threshold} dB`);

  // Lautheit: Limiter-Gain bis zum Ziel; zu laut → erst Gain zurück, dann Trim
  let delta = target.lufs - I + (m.comp.on ? m.comp.makeup : 0);
  // Ein Limiter, der schon arbeitet, setzt Gain nicht 1:1 in Lautheit um
  if (delta > 0 && m.limiter.on && m.limiter.gain > 4) delta *= 1.15;
  let gain = (m.limiter.on ? m.limiter.gain : 0) + delta;
  let trim = s.input.trim;
  if (gain < 0) {
    trim = clamp(half(trim + gain), TRIM_RANGE.min, TRIM_RANGE.max);
    gain = 0;
  }
  s.limiter.on = true;
  s.limiter.gain = Math.round(clamp(gain, LIMIT_GAIN.min, LIMIT_GAIN.max) * 10) / 10;
  s.limiter.ceiling = target.tp;
  if (trim !== s.input.trim) notes.push(`Trim ${fmt(trim - s.input.trim)}`);
  s.input.trim = trim;
  notes.push(`Limiter ${fmt(s.limiter.gain)} für ${target.lufs} LUFS`);
  if (gain > LIMIT_GAIN.max) notes.push('Ziel zu laut für den Limiter');
  s.preset = m.preset ? `${m.preset.slice(0, 30)} + AUTO` : 'AUTO';
  return { snap: s, notes };
}
