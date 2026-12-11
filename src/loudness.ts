// Lautheitsanzeige der Mastering-Konsole nach EBU R128 / ITU-R BS.1770-4. Die Messung je 100 ms
// (K-bewertete Energie, True Peak, Korrelation) kommt aus audio/masteringdsp.ts (LoudnessDsp) im
// Browser bzw. aus der Rust-Engine; hier wird daraus Momentary (400 ms), Short-Term (3 s),
// Integrated (gegatet) und Loudness Range (LRA) berechnet. Reine Logik, ohne Web Audio.
import { LOUD_FIELDS } from './audio/masteringdsp';

/** Lautheit (LUFS) aus mittlerer Energie (Summe der Kanäle) */
export function lufsOf(z: number): number {
  return z > 0 ? -0.691 + 10 * Math.log10(z) : -Infinity;
}

const ABS_GATE = -70;
/** Ein Integrated-Block ist 400 ms = 4 Messblöcke, gleitend alle 100 ms (75 % Überlappung) */
const M_BLOCKS = 4;
/** Short-Term: 3 s */
const S_BLOCKS = 30;
/** Korrelation: über 300 ms */
const C_BLOCKS = 3;

export interface LoudnessReadout {
  momentary: number;
  shortTerm: number;
  integrated: number;
  lra: number;
  /** Höchster True Peak seit dem Zurücksetzen (dBTP) */
  truePeak: number;
  /** -1 … +1 */
  correlation: number;
  /** Gemessene Zeit (s) */
  seconds: number;
}

export class LoudnessStats {
  /** Energie je 100-ms-Block (L + R) */
  private z: number[] = [];
  /** Energie jedes 400-ms-Fensters (für Integrated) und jedes 3-s-Fensters (für LRA) */
  private mz: number[] = [];
  private sz: number[] = [];
  private tp = 0;
  private corr: number[][] = [];
  private cache: { integrated: number; lra: number; at: number } = { integrated: -Infinity, lra: 0, at: -1 };

  reset(): void {
    this.z = [];
    this.mz = [];
    this.sz = [];
    this.tp = 0;
    this.corr = [];
    this.cache = { integrated: -Infinity, lra: 0, at: -1 };
  }

  /** Blöcke aus der Messung (je LOUD_FIELDS Werte hintereinander) */
  push(blocks: ArrayLike<number>): void {
    for (let o = 0; o + LOUD_FIELDS <= blocks.length; o += LOUD_FIELDS) {
      this.z.push(blocks[o] + blocks[o + 1]);
      if (blocks[o + 2] > this.tp) this.tp = blocks[o + 2];
      this.corr.push([blocks[o + 3], blocks[o + 4], blocks[o + 5]]);
      if (this.corr.length > C_BLOCKS) this.corr.shift();
      const n = this.z.length;
      if (n >= M_BLOCKS) this.mz.push(this.mean(M_BLOCKS));
      if (n >= S_BLOCKS) this.sz.push(this.mean(S_BLOCKS));
    }
  }

  private mean(k: number): number {
    const z = this.z;
    let s = 0;
    for (let i = z.length - k; i < z.length; i++) s += z[i];
    return s / k;
  }

  get blocks(): number {
    return this.z.length;
  }

  /** Lautheit der letzten k Blöcke (kürzer am Anfang) */
  private recent(k: number): number {
    const n = Math.min(k, this.z.length);
    if (!n) return -Infinity;
    let s = 0;
    for (let i = this.z.length - n; i < this.z.length; i++) s += this.z[i];
    return lufsOf(s / n);
  }

  /** Integrated: absolutes Gate -70 LUFS, relatives Gate 10 LU unter dem Mittel */
  integrated(): number {
    this.update();
    return this.cache.integrated;
  }

  /** Loudness Range (EBU Tech 3342): 10. bis 95. Perzentil der Short-Term-Werte, Gates -70 / -20 LU */
  lra(): number {
    this.update();
    return this.cache.lra;
  }

  private update(): void {
    if (this.cache.at === this.z.length) return;
    this.cache.at = this.z.length;
    this.cache.integrated = gatedMean(this.mz, -10);
    const absOk = this.sz.filter((v) => lufsOf(v) > ABS_GATE);
    if (absOk.length < 2) {
      this.cache.lra = 0;
      return;
    }
    const rel = lufsOf(absOk.reduce((a, b) => a + b, 0) / absOk.length) - 20;
    const vals = absOk.map(lufsOf).filter((v) => v > rel).sort((a, b) => a - b);
    if (vals.length < 2) {
      this.cache.lra = 0;
      return;
    }
    const pct = (p: number) => vals[Math.min(vals.length - 1, Math.max(0, Math.round((p / 100) * (vals.length - 1))))];
    this.cache.lra = pct(95) - pct(10);
  }

  readout(): LoudnessReadout {
    let lr = 0,
      ll = 0,
      rr = 0;
    for (const [a, b, c] of this.corr) {
      lr += a;
      ll += b;
      rr += c;
    }
    const den = Math.sqrt(ll * rr);
    return {
      momentary: this.recent(M_BLOCKS),
      shortTerm: this.recent(S_BLOCKS),
      integrated: this.integrated(),
      lra: this.lra(),
      truePeak: this.tp > 0 ? 20 * Math.log10(this.tp) : -Infinity,
      // Stille zählt als "in Phase" (Zeiger in der Mitte rechts wie an echten Korrelationsmessern)
      correlation: den > 1e-12 ? Math.max(-1, Math.min(1, lr / den)) : 1,
      seconds: this.z.length * 0.1,
    };
  }
}

/** Mittelwert der Fenster über dem absoluten Gate und über dem relativen Gate (rel LU unter dem Mittel) */
export function gatedMean(windows: readonly number[], rel: number): number {
  let s = 0;
  let n = 0;
  for (const v of windows) {
    if (lufsOf(v) > ABS_GATE) {
      s += v;
      n++;
    }
  }
  if (!n) return -Infinity;
  const gate = lufsOf(s / n) + rel;
  let s2 = 0;
  let n2 = 0;
  for (const v of windows) {
    if (lufsOf(v) > ABS_GATE && lufsOf(v) > gate) {
      s2 += v;
      n2++;
    }
  }
  return n2 ? lufsOf(s2 / n2) : -Infinity;
}

export function formatLufs(v: number): string {
  return Number.isFinite(v) ? v.toFixed(1) : '--.-';
}
