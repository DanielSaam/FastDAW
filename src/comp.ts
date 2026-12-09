// Kanal-Kompressor im Stil der Dynamics-Sektion britischer Konsolen: Threshold, Ratio,
// Attack, Release, Make-up, IN-Taste und eine PRE-EQ-Taste, die den Kompressor vor den EQ legt.
//
// Alles hier ist reine Logik ohne Web Audio, damit es in Tests läuft. Die Audiokette steckt
// in audio/compchain.ts, die Oberfläche in ui/comp.ts.

export interface ChannelComp {
  /** DYN IN: false = überbrückt */
  on: boolean;
  /** true = Kompressor vor dem EQ, sonst (Standard) dahinter */
  preEq: boolean;
  /** Einsatzschwelle in dBFS */
  threshold: number;
  /** Kompressionsverhältnis x:1 */
  ratio: number;
  /** Ansprechzeit in ms */
  attack: number;
  /** Rücklaufzeit in ms */
  release: number;
  /** Zusätzliche Ausgangsverstärkung in dB */
  makeup: number;
}

export interface CompParam {
  min: number;
  max: number;
  def: number;
  /** Knopf läuft logarithmisch */
  log: boolean;
}

export type CompParamId = 'threshold' | 'ratio' | 'attack' | 'release' | 'makeup';

// Regelbereiche. Attack/Release sind durch DynamicsCompressorNode auf höchstens 1 s begrenzt.
export const COMP_PARAMS: Record<CompParamId, CompParam> = {
  threshold: { min: -40, max: 0, def: -20, log: false },
  ratio: { min: 1, max: 20, def: 4, log: true },
  attack: { min: 0.1, max: 30, def: 3, log: true },
  release: { min: 50, max: 1000, def: 300, log: true },
  makeup: { min: -10, max: 20, def: 0, log: false },
};

/** Weiches Knie in dB, fest wie bei den meisten Kanal-Kompressoren */
export const COMP_KNEE_DB = 3;

/** GR-Meter-Stufen in dB, wie die LED-Kette einer Dynamics-Sektion */
export const GR_STEPS = [1, 2, 3, 4, 6, 8, 10, 14, 20];

export function createComp(): ChannelComp {
  return {
    on: false,
    preEq: false,
    threshold: COMP_PARAMS.threshold.def,
    ratio: COMP_PARAMS.ratio.def,
    attack: COMP_PARAMS.attack.def,
    release: COMP_PARAMS.release.def,
    makeup: COMP_PARAMS.makeup.def,
  };
}

const num = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const clamp = (v: number, p: CompParam) => Math.min(p.max, Math.max(p.min, v));

/** Macht aus beliebigen gespeicherten Daten (alte Sessions, Backups) einen gültigen Kompressor. */
export function normalizeComp(raw: unknown): ChannelComp {
  const x = (raw ?? {}) as Partial<ChannelComp>;
  const c = createComp();
  c.on = x.on === true;
  c.preEq = x.preEq === true;
  for (const id of Object.keys(COMP_PARAMS) as CompParamId[]) {
    c[id] = clamp(num(x[id], c[id]), COMP_PARAMS[id]);
  }
  return c;
}

/** Werte für DynamicsCompressorNode (Zeiten in Sekunden) und den Make-up-Gain. */
export interface CompNodeSettings {
  threshold: number;
  knee: number;
  ratio: number;
  attack: number;
  release: number;
  makeupGain: number;
}

export function compNodeSettings(c: ChannelComp): CompNodeSettings {
  return {
    threshold: c.threshold,
    knee: COMP_KNEE_DB,
    ratio: c.ratio,
    attack: c.attack / 1000,
    release: c.release / 1000,
    makeupGain: Math.pow(10, c.makeup / 20),
  };
}

/**
 * Statische Kennlinie (Eingang → Ausgang in dB, ohne Make-up) mit weichem Knie.
 * Für die Anzeige; der Browser rechnet intern mit einer leicht anderen Knie-Form.
 */
export function compCurveDb(c: Pick<ChannelComp, 'threshold' | 'ratio'>, inDb: number, knee = COMP_KNEE_DB): number {
  const over = inDb - c.threshold;
  const slope = 1 / c.ratio - 1;
  if (knee > 0 && Math.abs(over) <= knee / 2) return inDb + (slope * (over + knee / 2) ** 2) / (2 * knee);
  if (over <= 0) return inDb;
  return c.threshold + over / c.ratio;
}

/**
 * Automatischer Pegelausgleich, den DynamicsCompressorNode laut Web-Audio-Spezifikation
 * selbst anwendet: (1 / Kennlinie bei 0 dBFS) ^ 0,6. Näherung für die Anzeige.
 */
export function autoMakeupDb(c: Pick<ChannelComp, 'threshold' | 'ratio'>): number {
  return -0.6 * compCurveDb(c, 0);
}

/** Wie viele LEDs der GR-Kette bei einer Pegelreduktion (dB, positiv) leuchten. */
export function grLeds(reductionDb: number): number {
  let n = 0;
  for (const s of GR_STEPS) if (reductionDb >= s - 0.25) n++;
  return n;
}

// ---------- Knopf-Kennlinien und Beschriftung ----------

export function paramToNorm(id: CompParamId, v: number): number {
  const p = COMP_PARAMS[id];
  const n = p.log ? Math.log(v / p.min) / Math.log(p.max / p.min) : (v - p.min) / (p.max - p.min);
  return Math.min(1, Math.max(0, n));
}

export function paramFromNorm(id: CompParamId, n: number): number {
  const p = COMP_PARAMS[id];
  const c = Math.min(1, Math.max(0, n));
  const v = p.log ? p.min * Math.pow(p.max / p.min, c) : p.min + c * (p.max - p.min);
  // Sinnvolle Rasterung je Parameter
  switch (id) {
    case 'ratio':
      return Math.round(v * 10) / 10;
    case 'attack':
      return v < 1 ? Math.round(v * 100) / 100 : Math.round(v * 10) / 10;
    case 'release':
      return Math.round(v);
    default:
      return Math.round(v * 10) / 10;
  }
}

export function formatParam(id: CompParamId, v: number): string {
  switch (id) {
    case 'threshold':
      return `${v.toFixed(1)} dB`;
    case 'ratio':
      return `${v >= 10 ? Math.round(v) : v.toFixed(1)}:1`;
    case 'attack':
      return `${v < 1 ? v.toFixed(2) : v.toFixed(1)} ms`;
    case 'release':
      return v >= 1000 ? '1.00 s' : `${Math.round(v)} ms`;
    case 'makeup':
      return `${v > 0 ? '+' : ''}${v.toFixed(1)} dB`;
  }
}
