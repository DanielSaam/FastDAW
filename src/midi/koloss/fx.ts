// Effektkette des KOLOSS (Stereo, hinter allen Stimmen): Drive → Chorus → Phaser → Delay → Hall.
// Speicher wird erst angelegt, wenn ein Effekt das erste Mal eingeschaltet ist.

import { type KFx, SYNC } from './params';

/** Schnelle weiche Sättigung (tanh-artig, ab |x| > 3 begrenzt) */
export function sat(x: number): number {
  if (x > 3) return 1;
  if (x < -3) return -1;
  const x2 = x * x;
  return (x * (27 + x2)) / (27 + 9 * x2);
}

/** Wie die Mischung klingt: bis 0.5 kommt der Effekt voll dazu, darüber tritt das Original zurück */
function wetDry(mix: number): [number, number] {
  return [1 - Math.max(0, mix - 0.5) * 2, Math.min(1, mix * 2)];
}

const COMBS = [1116, 1188, 1277, 1356];
const APS = [556, 441];
const SPREAD = 23;

class Reverb {
  private combs: Float32Array[] = [];
  private cIdx: number[] = [];
  private cLp: number[] = [];
  private aps: Float32Array[] = [];
  private aIdx: number[] = [];

  constructor(sr: number) {
    const k = sr / 44100;
    for (let ch = 0; ch < 2; ch++) {
      for (const c of COMBS) {
        this.combs.push(new Float32Array(Math.round((c + ch * SPREAD) * k * 1.25)));
        this.cIdx.push(0);
        this.cLp.push(0);
      }
      for (const a of APS) {
        this.aps.push(new Float32Array(Math.round((a + ch * SPREAD) * k)));
        this.aIdx.push(0);
      }
    }
  }

  process(L: Float32Array, R: Float32Array, from: number, to: number, size: number, damp: number, mix: number): void {
    const fb = 0.7 + size * 0.27;
    const d = 0.05 + damp * 0.6;
    const [dry, wet] = wetDry(mix);
    const nc = COMBS.length, na = APS.length;
    // Kammlänge wächst mit der Größe (kleiner Raum = kurze Wege)
    const lenK = 0.55 + size * 0.45;
    for (let i = from; i < to; i++) {
      const input = (L[i] + R[i]) * 0.5 * 0.2;
      let outL = 0, outR = 0;
      for (let ch = 0; ch < 2; ch++) {
        let acc = 0;
        for (let c = 0; c < nc; c++) {
          const j = ch * nc + c;
          const buf = this.combs[j];
          const len = Math.max(8, Math.floor(buf.length * lenK));
          let idx = this.cIdx[j];
          if (idx >= len) idx = 0;
          const y = buf[idx];
          this.cLp[j] = y + (this.cLp[j] - y) * d;
          buf[idx] = input + this.cLp[j] * fb;
          this.cIdx[j] = idx + 1;
          acc += y;
        }
        for (let a = 0; a < na; a++) {
          const j = ch * na + a;
          const buf = this.aps[j];
          const idx = this.aIdx[j];
          const b = buf[idx];
          const y = b - acc;
          buf[idx] = acc + b * 0.5;
          this.aIdx[j] = idx + 1 >= buf.length ? 0 : idx + 1;
          acc = y;
        }
        if (ch === 0) outL = acc;
        else outR = acc;
      }
      L[i] = L[i] * dry + outL * wet;
      R[i] = R[i] * dry + outR * wet;
    }
  }
}

class Delay {
  private l: Float32Array;
  private r: Float32Array;
  private w = 0;
  private lpL = 0;
  private lpR = 0;
  private hpL = 0;
  private hpR = 0;
  /** Geglättete Verzögerung in Samples (Tempowechsel springt nicht) */
  private cur = -1;

  constructor(private sr: number) {
    const n = 1 << Math.ceil(Math.log2(sr * 2.6));
    this.l = new Float32Array(n);
    this.r = new Float32Array(n);
  }

  process(L: Float32Array, R: Float32Array, from: number, to: number, beats: number, bpm: number, fb: number, tone: number, ping: boolean, mix: number): void {
    const target = Math.min(2.5, (beats * 60) / bpm) * this.sr;
    if (this.cur < 0) this.cur = target;
    const mask = this.l.length - 1;
    const lpC = Math.exp((-2 * Math.PI * (800 * Math.pow(20, tone))) / this.sr);
    const hpC = Math.exp((-2 * Math.PI * 90) / this.sr);
    const [dry, wet] = wetDry(mix);
    for (let i = from; i < to; i++) {
      this.cur += (target - this.cur) * 0.0005;
      const rp = this.w - this.cur;
      const ri = Math.floor(rp);
      const fr = rp - ri;
      const a = (ri & mask), b = (ri + 1) & mask;
      let dl = this.l[a] + (this.l[b] - this.l[a]) * fr;
      let dr = this.r[a] + (this.r[b] - this.r[a]) * fr;
      // Rückkopplung wird dunkler und verliert Bass, wie bei einem Bandecho
      this.lpL = dl + (this.lpL - dl) * lpC;
      this.lpR = dr + (this.lpR - dr) * lpC;
      this.hpL = this.lpL + (this.hpL - this.lpL) * hpC;
      this.hpR = this.lpR + (this.hpR - this.lpR) * hpC;
      dl = this.lpL - this.hpL;
      dr = this.lpR - this.hpR;
      const wi = this.w & mask;
      if (ping) {
        this.l[wi] = (L[i] + R[i]) * 0.5 + dr * fb;
        this.r[wi] = dl * fb;
      } else {
        this.l[wi] = L[i] + dl * fb;
        this.r[wi] = R[i] + dr * fb;
      }
      this.w++;
      L[i] = L[i] * dry + dl * wet;
      R[i] = R[i] * dry + dr * wet;
    }
  }
}

class Chorus {
  private l: Float32Array;
  private r: Float32Array;
  private w = 0;
  private ph = 0;

  constructor(private sr: number) {
    const n = 1 << Math.ceil(Math.log2(sr * 0.05));
    this.l = new Float32Array(n);
    this.r = new Float32Array(n);
  }

  private rd(buf: Float32Array, mask: number, d: number): number {
    const rp = this.w - d;
    const ri = Math.floor(rp);
    const fr = rp - ri;
    const x = buf[ri & mask];
    return x + (buf[(ri + 1) & mask] - x) * fr;
  }

  process(L: Float32Array, R: Float32Array, from: number, to: number, rate: number, depth: number, mix: number): void {
    const mask = this.l.length - 1;
    const inc = (0.08 * Math.pow(40, rate)) / this.sr;
    const base = 0.011 * this.sr, dep = (0.0005 + depth * 0.007) * this.sr;
    const [dry, wet] = wetDry(mix);
    for (let i = from; i < to; i++) {
      const wi = this.w & mask;
      this.l[wi] = L[i];
      this.r[wi] = R[i];
      this.ph += inc;
      if (this.ph >= 1) this.ph -= 1;
      const s1 = Math.sin(2 * Math.PI * this.ph);
      const s2 = Math.sin(2 * Math.PI * (this.ph + 0.25));
      // Über Kreuz: jede Seite bekommt zwei verschieden modulierte Kopien
      const wl = this.rd(this.l, mask, base + dep * s1) * 0.7 + this.rd(this.r, mask, base * 1.3 + dep * s2) * 0.3;
      const wr = this.rd(this.r, mask, base - dep * s1) * 0.7 + this.rd(this.l, mask, base * 1.3 - dep * s2) * 0.3;
      this.w++;
      L[i] = L[i] * dry + wl * wet;
      R[i] = R[i] * dry + wr * wet;
    }
  }
}

class Phaser {
  private zl = new Float64Array(4);
  private zr = new Float64Array(4);
  private ph = 0;
  private fbl = 0;
  private fbr = 0;

  constructor(private sr: number) {}

  /** Allpass-Koeffizient für die LFO-Stellung s (-1…1) */
  private coef(s: number, depth: number): number {
    const f = 250 * Math.pow(14, depth * (0.5 + 0.5 * s));
    const t = Math.tan((Math.PI * Math.min(f, this.sr * 0.45)) / this.sr);
    return (t - 1) / (t + 1);
  }

  process(L: Float32Array, R: Float32Array, from: number, to: number, rate: number, depth: number, fb: number, mix: number): void {
    const inc = (0.05 * Math.pow(60, rate)) / this.sr;
    const [dry, wet] = wetDry(mix);
    let al = 0, ar = 0;
    for (let i = from; i < to; i++) {
      if ((i - from) % 16 === 0) {
        this.ph += inc * 16;
        if (this.ph >= 1) this.ph -= 1;
        al = this.coef(Math.sin(2 * Math.PI * this.ph), depth);
        ar = this.coef(Math.sin(2 * Math.PI * (this.ph + 0.25)), depth);
      }
      let xl = L[i] + this.fbl * fb;
      let xr = R[i] + this.fbr * fb;
      for (let s = 0; s < 4; s++) {
        const yl = al * xl + this.zl[s];
        this.zl[s] = xl - al * yl;
        xl = yl;
        const yr = ar * xr + this.zr[s];
        this.zr[s] = xr - ar * yr;
        xr = yr;
      }
      this.fbl = xl;
      this.fbr = xr;
      L[i] = L[i] * dry + (L[i] + xl) * 0.5 * wet;
      R[i] = R[i] * dry + (R[i] + xr) * 0.5 * wet;
    }
  }
}

export interface FxMods {
  dist: number;
  chorus: number;
  delay: number;
  reverb: number;
}

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

export class FxChain {
  private reverb: Reverb | null = null;
  private delay: Delay | null = null;
  private chorus: Chorus | null = null;
  private phaser: Phaser | null = null;
  private dlpL = 0;
  private dlpR = 0;

  constructor(private sr: number) {}

  process(L: Float32Array, R: Float32Array, from: number, to: number, fx: KFx, bpm: number, m: FxMods): void {
    const sr = this.sr;
    if (fx.dist.on) {
      const drive = clamp01(fx.dist.drive + m.dist);
      const pre = 1 + drive * drive * 30;
      const post = 1 / (1 + drive * 2.5);
      const c = Math.exp((-2 * Math.PI * (700 * Math.pow(26, fx.dist.tone))) / sr);
      const [dry, wet] = wetDry(fx.dist.mix);
      for (let i = from; i < to; i++) {
        const yl = sat(L[i] * pre) * post;
        const yr = sat(R[i] * pre) * post;
        this.dlpL = yl + (this.dlpL - yl) * c;
        this.dlpR = yr + (this.dlpR - yr) * c;
        L[i] = L[i] * dry + this.dlpL * wet;
        R[i] = R[i] * dry + this.dlpR * wet;
      }
    }
    if (fx.chorus.on) (this.chorus ??= new Chorus(sr)).process(L, R, from, to, fx.chorus.rate, fx.chorus.depth, clamp01(fx.chorus.mix + m.chorus));
    if (fx.phaser.on) (this.phaser ??= new Phaser(sr)).process(L, R, from, to, fx.phaser.rate, fx.phaser.depth, fx.phaser.fb, fx.phaser.mix);
    if (fx.delay.on) (this.delay ??= new Delay(sr)).process(L, R, from, to, SYNC[fx.delay.sync].beats || 0.75, bpm, fx.delay.fb, fx.delay.tone, fx.delay.ping, clamp01(fx.delay.mix + m.delay));
    // Mischung 0 (z. B. HALL-Makro zugedreht): nichts rechnen, spart auf dem Handy merklich
    const rvMix = clamp01(fx.reverb.mix + m.reverb);
    if (fx.reverb.on && rvMix > 0) (this.reverb ??= new Reverb(sr)).process(L, R, from, to, fx.reverb.size, fx.reverb.damp, rvMix);
  }
}

/** Wie lange die Effekte nach dem letzten Ton noch nachklingen (s) */
export function fxTail(fx: KFx, bpm: number): number {
  let t = 0;
  if (fx.chorus.on || fx.phaser.on) t = 0.05;
  if (fx.delay.on) {
    const d = Math.min(2.5, ((SYNC[fx.delay.sync].beats || 0.75) * 60) / bpm);
    t = Math.max(t, Math.min(10, d * (Math.log(1e-3) / Math.log(Math.max(0.05, fx.delay.fb)) + 1)));
  }
  if (fx.reverb.on && fx.reverb.mix > 0) t = Math.max(t, 0.4 + fx.reverb.size * 5);
  return t;
}
