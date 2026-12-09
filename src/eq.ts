// Kanal-EQ: Datenmodell, Modell-Beschreibungen und Frequenzgang-Berechnung.
//
// Ein EQ-"Modell" beschreibt eine Konsolen-Charakteristik: welche Bänder es gibt, welche
// Regelbereiche, welche Knopffarben. Die Audiokette (audio/eqchain.ts) und die Oberfläche
// (ui/eq.ts) werden komplett aus dieser Beschreibung gebaut. Ein weiteres Modell (z. B. eine
// warme amerikanische Konsole) ist damit nur ein weiterer Eintrag in EQ_MODELS.
//
// Alles hier ist reine Logik ohne Web Audio, damit es in Tests läuft.

export type EqModelId = 'brit';

/** Filtertypen wie bei BiquadFilterNode */
export type BandKind = 'lowshelf' | 'peaking' | 'highshelf';

export interface EqBandState {
  freq: number;
  gain: number;
  q: number;
  /** Shelf-Bänder: auf Glockencharakteristik umgeschaltet */
  bell: boolean;
}

export interface ChannelEq {
  model: EqModelId;
  /** EQ IN: false = komplett überbrückt */
  on: boolean;
  /** Hochpass-Eckfrequenz in Hz, 0 = aus */
  hpf: number;
  bands: EqBandState[];
}

export interface Range {
  min: number;
  max: number;
  def: number;
}

export interface BandSpec {
  id: string;
  label: string;
  kind: BandKind;
  /** Kappenfarbe der Knöpfe dieses Bandes */
  color: string;
  freq: Range;
  gain: Range;
  /** Nur bei voll parametrischen Bändern */
  q?: Range;
  /** Shelf mit BELL-Taste; Güte in Glockenstellung */
  bellQ?: number;
}

export interface EqModelSpec {
  id: EqModelId;
  /** Beschriftung auf der Frontplatte */
  name: string;
  hpf: Range & { color: string };
  bands: BandSpec[];
}

// Britische 4000er-Kanal-EQ-Charakteristik: bunte Kappen, knackige Bänder, Shelves mit BELL-Taste.
export const BRIT: EqModelSpec = {
  id: 'brit',
  name: 'BRIT CHANNEL EQ',
  hpf: { min: 20, max: 350, def: 0, color: '#d9d9d4' },
  bands: [
    { id: 'lf', label: 'LF', kind: 'lowshelf', color: '#4a3a30', freq: { min: 30, max: 450, def: 100 }, gain: { min: -15, max: 15, def: 0 }, bellQ: 0.7 },
    { id: 'lmf', label: 'LMF', kind: 'peaking', color: '#2f63c4', freq: { min: 200, max: 2500, def: 600 }, gain: { min: -15, max: 15, def: 0 }, q: { min: 0.5, max: 3, def: 1 } },
    { id: 'hmf', label: 'HMF', kind: 'peaking', color: '#2e9a4a', freq: { min: 600, max: 7000, def: 2500 }, gain: { min: -15, max: 15, def: 0 }, q: { min: 0.5, max: 3, def: 1 } },
    { id: 'hf', label: 'HF', kind: 'highshelf', color: '#c8302a', freq: { min: 1500, max: 16000, def: 8000 }, gain: { min: -15, max: 15, def: 0 }, bellQ: 0.7 },
  ],
};

export const EQ_MODELS: Record<EqModelId, EqModelSpec> = { brit: BRIT };

export function eqSpec(eq: Pick<ChannelEq, 'model'>): EqModelSpec {
  return EQ_MODELS[eq.model] ?? BRIT;
}

export function createEq(model: EqModelId = 'brit'): ChannelEq {
  const spec = EQ_MODELS[model];
  return {
    model,
    on: true,
    hpf: spec.hpf.def,
    bands: spec.bands.map((b) => ({ freq: b.freq.def, gain: b.gain.def, q: b.q?.def ?? b.bellQ ?? 0.7, bell: false })),
  };
}

const clamp = (v: number, r: Pick<Range, 'min' | 'max'>) => Math.min(r.max, Math.max(r.min, v));
const num = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);

/** Macht aus beliebigen gespeicherten Daten (alte Sessions, Backups) einen gültigen EQ. */
export function normalizeEq(raw: unknown): ChannelEq {
  const x = (raw ?? {}) as Partial<ChannelEq>;
  const model: EqModelId = x.model && x.model in EQ_MODELS ? x.model : 'brit';
  const spec = EQ_MODELS[model];
  const eq = createEq(model);
  eq.on = typeof x.on === 'boolean' ? x.on : true;
  const hpf = num(x.hpf, 0);
  eq.hpf = hpf <= 0 ? 0 : clamp(hpf, spec.hpf);
  const bands = Array.isArray(x.bands) ? x.bands : [];
  spec.bands.forEach((b, i) => {
    const s = (bands[i] ?? {}) as Partial<EqBandState>;
    const d = eq.bands[i];
    d.freq = clamp(num(s.freq, d.freq), b.freq);
    d.gain = clamp(num(s.gain, d.gain), b.gain);
    if (b.q) d.q = clamp(num(s.q, d.q), b.q);
    d.bell = !!b.bellQ && s.bell === true;
  });
  return eq;
}

/** true, wenn der EQ das Signal nicht verändert (aus oder alles neutral). */
export function isEqFlat(eq: ChannelEq): boolean {
  return !eq.on || (eq.hpf === 0 && eq.bands.every((b) => b.gain === 0));
}

// ---------- Filter ----------

export interface FilterSetting {
  type: BiquadFilterType;
  frequency: number;
  /** Wie BiquadFilterNode.Q: bei highpass in dB, bei peaking linear, bei Shelves ignoriert */
  Q: number;
  gain: number;
}

/** Q-Wert in dB für einen Butterworth-Hochpass (Q = 1/√2), siehe Web-Audio-Spezifikation. */
export const BUTTERWORTH_Q_DB = 20 * Math.log10(Math.SQRT1_2);

/** Hochpass "aus": Eckfrequenz weit unter dem Hörbereich, damit sich nichts hörbar ändert. */
export const HPF_OFF_HZ = 2;

/** Übersetzt den EQ in Filtereinstellungen, in Signalreihenfolge (Hochpass zuerst). */
export function eqFilters(eq: ChannelEq): FilterSetting[] {
  const spec = eqSpec(eq);
  const out: FilterSetting[] = [
    { type: 'highpass', frequency: eq.hpf > 0 ? eq.hpf : HPF_OFF_HZ, Q: BUTTERWORTH_Q_DB, gain: 0 },
  ];
  spec.bands.forEach((b, i) => {
    const s = eq.bands[i];
    if (b.kind === 'peaking') out.push({ type: 'peaking', frequency: s.freq, Q: s.q, gain: s.gain });
    else if (s.bell && b.bellQ) out.push({ type: 'peaking', frequency: s.freq, Q: b.bellQ, gain: s.gain });
    else out.push({ type: b.kind, frequency: s.freq, Q: 1, gain: s.gain });
  });
  return out;
}

/**
 * Betrag eines Biquads bei Frequenz f, nach den Formeln der Web-Audio-Spezifikation
 * (dieselben, die der Browser für BiquadFilterNode verwendet).
 */
export function biquadMagnitude(s: FilterSetting, f: number, sampleRate: number): number {
  const nyq = sampleRate / 2;
  const f0 = Math.min(s.frequency, nyq * 0.999);
  const w0 = (2 * Math.PI * f0) / sampleRate;
  const cos = Math.cos(w0);
  const sin = Math.sin(w0);
  const A = Math.pow(10, s.gain / 40);
  let b0: number, b1: number, b2: number, a0: number, a1: number, a2: number;
  switch (s.type) {
    case 'highpass': {
      const alpha = sin / (2 * Math.pow(10, s.Q / 20));
      b0 = (1 + cos) / 2;
      b1 = -(1 + cos);
      b2 = (1 + cos) / 2;
      a0 = 1 + alpha;
      a1 = -2 * cos;
      a2 = 1 - alpha;
      break;
    }
    case 'peaking': {
      const alpha = sin / (2 * s.Q);
      b0 = 1 + alpha * A;
      b1 = -2 * cos;
      b2 = 1 - alpha * A;
      a0 = 1 + alpha / A;
      a1 = -2 * cos;
      a2 = 1 - alpha / A;
      break;
    }
    case 'lowshelf':
    case 'highshelf': {
      // Shelf-Steilheit S = 1 (fest in Web Audio)
      const alpha = (sin / 2) * Math.SQRT2;
      const k = 2 * Math.sqrt(A) * alpha;
      const sign = s.type === 'lowshelf' ? 1 : -1;
      b0 = A * (A + 1 - sign * (A - 1) * cos + k);
      b1 = sign * 2 * A * (A - 1 - sign * (A + 1) * cos);
      b2 = A * (A + 1 - sign * (A - 1) * cos - k);
      a0 = A + 1 + sign * (A - 1) * cos + k;
      a1 = -sign * 2 * (A - 1 + sign * (A + 1) * cos);
      a2 = A + 1 + sign * (A - 1) * cos - k;
      break;
    }
    default:
      return 1;
  }
  const w = (2 * Math.PI * f) / sampleRate;
  // |H(e^jw)| über Real- und Imaginärteil von Zähler und Nenner
  const c1 = Math.cos(w);
  const s1 = Math.sin(w);
  const c2 = Math.cos(2 * w);
  const s2 = Math.sin(2 * w);
  const nr = b0 + b1 * c1 + b2 * c2;
  const ni = -(b1 * s1 + b2 * s2);
  const dr = a0 + a1 * c1 + a2 * c2;
  const di = -(a1 * s1 + a2 * s2);
  return Math.sqrt((nr * nr + ni * ni) / (dr * dr + di * di));
}

/** Gesamter Frequenzgang in dB an den Frequenzen freqs. */
export function eqResponseDb(eq: ChannelEq, freqs: ArrayLike<number>, sampleRate = 48000): Float32Array {
  const out = new Float32Array(freqs.length);
  if (!eq.on) return out;
  const filters = eqFilters(eq);
  for (let i = 0; i < freqs.length; i++) {
    let m = 1;
    for (const f of filters) m *= biquadMagnitude(f, freqs[i], sampleRate);
    out[i] = 20 * Math.log10(Math.max(m, 1e-6));
  }
  return out;
}

// ---------- Knopf-Kennlinien ----------

/** Frequenz- und Q-Knöpfe laufen logarithmisch, Gain linear. */
export function toNorm(v: number, r: Pick<Range, 'min' | 'max'>, log: boolean): number {
  const n = log ? Math.log(v / r.min) / Math.log(r.max / r.min) : (v - r.min) / (r.max - r.min);
  return Math.min(1, Math.max(0, n));
}

export function fromNorm(n: number, r: Pick<Range, 'min' | 'max'>, log: boolean): number {
  const c = Math.min(1, Math.max(0, n));
  return log ? r.min * Math.pow(r.max / r.min, c) : r.min + c * (r.max - r.min);
}

export function formatHz(f: number): string {
  if (f >= 1000) return `${(f / 1000).toFixed(f >= 10000 ? 1 : 2)}k`;
  return `${Math.round(f)}`;
}

export function formatGain(g: number): string {
  const v = Math.round(g * 10) / 10;
  return (v > 0 ? '+' : '') + v.toFixed(1);
}
