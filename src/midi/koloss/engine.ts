// Klangerzeugung des KOLOSS. Eine KolossEngine ist ein ganzes Instrument (Stimmen, Arpeggiator,
// Effekte) und rechnet Stereo. Dieselbe Klasse spielt live im AudioWorklet (Keyboard) und offline
// im Web Worker (MIDI-Clips, renderKoloss), damit beides gleich klingt.
//
// CPU: Stimmen rechnen in Blöcken zu 16 Samples (Modulation, Filterkoeffizienten, Tabellenstufe
// einmal je Block), je Sample nur Tabellen lesen, Filter und Hüllkurve. Kein Speicher wird im
// Audiopfad angelegt.

import { type Note, ticksToSec } from '../notes';
import { FxChain, type FxMods, fxTail, sat } from './fx';
import { type KEnv, type KFilter, type KLfo, type KOsc, type KolossParams, MOD_DESTS, type ModDest, POLY_MAX, SYNC, UNI_MAX } from './params';
import { FRAMES, type Table, getTable, levelFor } from './tables';

const BLOCK = 16;
const mtof = (p: number) => 440 * Math.pow(2, (p - 69) / 12);
const D = Object.fromEntries(MOD_DESTS.map((d, i) => [d, i])) as Record<ModDest, number>;
const ND = MOD_DESTS.length;
const SRC_INDEX: Record<string, number> = { env2: 0, env3: 1, lfo1: 2, lfo2: 3, lfo3: 4, vel: 5, key: 6, rand: 7, m1: 8, m2: 9, m3: 10, m4: 11 };

/** Zeitkonstante, die in t Sekunden auf -60 dB fällt */
const expCoef = (t: number, sr: number) => Math.exp(-6.9 / Math.max(1, t * sr));

/** Deterministischer Zufall 0…1 aus einer ganzen Zahl (S&H, Zufalls-LFO) */
function hash01(n: number): number {
  let x = (n * 2654435761) ^ 0x9e3779b9;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  return ((x ^ (x >>> 16)) >>> 0) / 4294967296;
}

function lfoShape(shape: KLfo['shape'], ph: number, seed: number): number {
  const c = Math.floor(ph);
  const x = ph - c;
  switch (shape) {
    case 'sine':
      return Math.sin(2 * Math.PI * x);
    case 'tri':
      return 1 - 4 * Math.abs(((x + 0.25) % 1) - 0.5);
    case 'saw':
      return 1 - 2 * x;
    case 'ramp':
      return 2 * x - 1;
    case 'square':
      return x < 0.5 ? 1 : -1;
    case 'sh':
      return hash01(c + seed) * 2 - 1;
    default: {
      const a = hash01(c + seed), b = hash01(c + 1 + seed);
      const t = (1 - Math.cos(Math.PI * x)) * 0.5;
      return (a + (b - a) * t) * 2 - 1;
    }
  }
}

/** ADSR: Attack linear, Decay und Release exponentiell */
class Env {
  stage = 0; // 0 aus, 1 attack, 2 decay/sustain, 3 release
  v = 0;
  private atk = 0;
  private dc = 0;
  private rc = 0;
  private s = 0;

  set(e: KEnv, sr: number): void {
    this.atk = 1 / Math.max(1, e.a * sr);
    this.dc = expCoef(e.d, sr);
    this.rc = expCoef(e.r, sr);
    this.s = e.s;
  }

  gate(): void {
    this.stage = 1;
  }

  release(): void {
    if (this.stage) this.stage = 3;
  }

  next(): number {
    switch (this.stage) {
      case 1:
        this.v += this.atk;
        if (this.v >= 1) {
          this.v = 1;
          this.stage = 2;
        }
        break;
      case 2:
        this.v = this.s + (this.v - this.s) * this.dc;
        break;
      case 3:
        this.v *= this.rc;
        if (this.v < 1e-5) {
          this.v = 0;
          this.stage = 0;
        }
        break;
    }
    return this.v;
  }
}

/** Zwei TPT-State-Variable-Filter (12 dB) je Kanal; LP 24 = zwei Stufen hintereinander */
class Filter {
  private s = new Float64Array(8); // [l1a, l1b, l2a, l2b, r1a, r1b, r2a, r2b]
  private a1 = 0;
  private a2 = 0;
  private a3 = 0;
  private k = 2;
  private b1 = 0;
  private b2 = 0;
  private b3 = 0;
  private kb = 1.41;
  private pre = 1;
  private post = 1;
  type: KFilter['type'] = 'lp24';
  outL = 0;
  outR = 0;

  reset(): void {
    this.s.fill(0);
    this.lastFc = -1;
  }

  private lastFc = -1;
  private lastReso = -1;
  private lastDrive = -1;

  setup(type: KFilter['type'], fc: number, reso: number, drive: number, sr: number): void {
    if (fc === this.lastFc && reso === this.lastReso && drive === this.lastDrive && type === this.type) return;
    this.lastFc = fc;
    this.lastReso = reso;
    this.lastDrive = drive;
    this.type = type;
    const g = Math.tan((Math.PI * fc) / sr);
    const r = Math.min(1, Math.max(0, reso));
    this.k = 2 - 1.96 * r * (type === 'lp24' || type === 'dirty' ? 1 : 0.98);
    this.a1 = 1 / (1 + g * (g + this.k));
    this.a2 = g * this.a1;
    this.a3 = g * this.a2;
    // Erste Stufe des 24-dB-Filters ohne Resonanz (sonst zwei Spitzen)
    this.kb = 1.41;
    this.b1 = 1 / (1 + g * (g + this.kb));
    this.b2 = g * this.b1;
    this.b3 = g * this.b2;
    const d = type === 'dirty' ? 0.35 + drive : drive;
    this.pre = 1 + d * d * 8;
    this.post = d > 0 ? 1 / (1 + d * 1.6) : 1;
  }

  /** Ein Stereo-Sample filtern; Ergebnis in outL/outR */
  run(xl: number, xr: number): void {
    const s = this.s;
    if (this.pre !== 1) {
      xl = sat(xl * this.pre) * this.post * 1.4;
      xr = sat(xr * this.pre) * this.post * 1.4;
    }
    const { a1, a2, a3, k } = this;
    const type = this.type;
    if (type === 'lp24' || type === 'dirty') {
      const { b1, b2, b3 } = this;
      // Links
      let v3 = xl - s[1];
      let v1 = b1 * s[0] + b2 * v3;
      let v2 = s[1] + b2 * s[0] + b3 * v3;
      s[0] = 2 * v1 - s[0];
      s[1] = 2 * v2 - s[1];
      let x = type === 'dirty' ? sat(v2 * 1.5) : v2;
      v3 = x - s[3];
      v1 = a1 * s[2] + a2 * v3;
      v2 = s[3] + a2 * s[2] + a3 * v3;
      s[2] = 2 * v1 - s[2];
      s[3] = 2 * v2 - s[3];
      this.outL = v2;
      // Rechts
      v3 = xr - s[5];
      v1 = b1 * s[4] + b2 * v3;
      v2 = s[5] + b2 * s[4] + b3 * v3;
      s[4] = 2 * v1 - s[4];
      s[5] = 2 * v2 - s[5];
      x = type === 'dirty' ? sat(v2 * 1.5) : v2;
      v3 = x - s[7];
      v1 = a1 * s[6] + a2 * v3;
      v2 = s[7] + a2 * s[6] + a3 * v3;
      s[6] = 2 * v1 - s[6];
      s[7] = 2 * v2 - s[7];
      this.outR = v2;
      return;
    }
    let v3 = xl - s[1];
    let v1 = a1 * s[0] + a2 * v3;
    let v2 = s[1] + a2 * s[0] + a3 * v3;
    s[0] = 2 * v1 - s[0];
    s[1] = 2 * v2 - s[1];
    this.outL = type === 'lp12' ? v2 : type === 'bp' ? v1 * k : type === 'hp12' ? xl - k * v1 - v2 : xl - k * v1;
    v3 = xr - s[5];
    v1 = a1 * s[4] + a2 * v3;
    v2 = s[5] + a2 * s[4] + a3 * v3;
    s[4] = 2 * v1 - s[4];
    s[5] = 2 * v2 - s[5];
    this.outR = type === 'lp12' ? v2 : type === 'bp' ? v1 * k : type === 'hp12' ? xr - k * v1 - v2 : xr - k * v1;
  }
}

/** Ein Wavetable-Oszillator mit bis zu 8 Unisono-Stimmen */
class Osc {
  ph = new Float64Array(UNI_MAX);
  inc = new Float64Array(UNI_MAX);
  gl = new Float64Array(UNI_MAX);
  gr = new Float64Array(UNI_MAX);
  n = 1;
  t0: Float32Array = new Float32Array(2);
  t1: Float32Array = new Float32Array(2);
  ff = 0;
  size = 1;
  private last = new Float64Array(7).fill(NaN);
  private table: Table | null = null;

  start(o: KOsc, rnd: () => number): void {
    this.last[0] = NaN;
    for (let u = 0; u < UNI_MAX; u++) this.ph[u] = o.rnd ? rnd() : (u * 0.37) % 1;
  }

  /** Einstellungen für einen Block */
  setup(o: KOsc, table: Table, freq: number, pos: number, detune: number, level: number, pan: number, sr: number): void {
    // Unverändert seit dem letzten Block (häufig: ruhig gehaltene Note): nichts neu rechnen
    const c = this.last;
    if (c[0] === freq && c[1] === pos && c[2] === detune && c[3] === level && c[4] === pan && c[5] === o.uni && c[6] === o.spread && this.table === table) return;
    c[0] = freq;
    c[1] = pos;
    c[2] = detune;
    c[3] = level;
    c[4] = pan;
    c[5] = o.uni;
    c[6] = o.spread;
    this.table = table;
    const n = o.uni;
    this.n = n;
    const cents = Math.pow(detune, 1.5) * 55;
    const norm = level / Math.sqrt(n);
    let fmax = freq;
    for (let u = 0; u < n; u++) {
      const off = n > 1 ? (u / (n - 1)) * 2 - 1 : 0;
      const f = freq * Math.pow(2, (off * cents) / 1200);
      if (f > fmax) fmax = f;
      this.inc[u] = f / sr;
      const p = Math.max(-1, Math.min(1, pan + off * o.spread * (u % 2 ? -1 : 1)));
      const a = ((p + 1) * Math.PI) / 4;
      this.gl[u] = Math.cos(a) * norm;
      this.gr[u] = Math.sin(a) * norm;
    }
    const lvl = levelFor(fmax, sr);
    const k = Math.max(0, Math.min(1, pos)) * (FRAMES - 1);
    const f0 = Math.min(FRAMES - 2, Math.floor(k));
    this.ff = k - f0;
    this.t0 = table[f0][lvl];
    this.t1 = table[f0 + 1][lvl];
    this.size = this.t0.length - 1;
  }
}

const OSC_A = 0, OSC_B = 1;

class Voice {
  active = false;
  /** Taste gehalten */
  gated = false;
  /** Gespielte Taste (für Note-Off), -1 = losgelassen */
  note = -1;
  /** Reihenfolge des Anschlags (älteste wird zuerst ersetzt) */
  age = 0;
  vel = 1;
  rand = 0;
  pitch = 60;
  private target = 60;
  private glideLeft = 0;
  /** Schnelles Ausblenden beim Ersetzen (Stimmenklau) */
  private kill = 0;
  private n = 0;
  readonly env1 = new Env();
  readonly env2 = new Env();
  readonly env3 = new Env();
  private lfoPh = new Float64Array(3);
  private lfoSeed = 0;
  private osc = [new Osc(), new Osc()];
  private f1 = new Filter();
  private f2 = new Filter();
  private acc = new Float64Array(ND);
  private src = new Float64Array(12);
  private subPh = 0;
  private noiseLp = 0;
  private rnd = 1;
  private gain = 0;
  private panL = 1;
  private panR = 1;
  private fmAmt = 0;
  private subLvl = 0;
  private noiseLvl = 0;
  private subInc = 0;
  /** Block-Puffer: Oszillator-Summe links/rechts, Mono-Summe von B */
  private bl = new Float64Array(BLOCK);
  private br = new Float64Array(BLOCK);
  private bm = new Float64Array(BLOCK);
  private fOn1 = false;
  private fOn2 = false;

  constructor(private eng: KolossEngine) {}

  private random(): number {
    let r = this.rnd;
    r ^= r << 13;
    r ^= r >>> 17;
    r ^= r << 5;
    this.rnd = r;
    return (r >>> 0) / 4294967296;
  }

  start(p: number, vel: number, seed: number, legatoFrom?: number): void {
    const e = this.eng, k = e.p, sr = e.sr;
    const wasActive = this.active;
    this.active = true;
    this.gated = true;
    this.note = p;
    this.vel = vel;
    this.age = seed;
    this.kill = 0;
    this.rnd = (seed * 2654435761) >>> 0 || 1;
    this.rand = this.random();
    this.target = p;
    if (legatoFrom !== undefined) {
      this.pitch = legatoFrom;
      this.glideLeft = Math.max(1, k.glide * sr);
    } else {
      this.pitch = p;
      this.glideLeft = 0;
    }
    this.env1.set(k.env1, sr);
    this.env2.set(k.env2, sr);
    this.env3.set(k.env3, sr);
    // Neu anschlagen aus dem aktuellen Pegel (Mono-Stimme, die noch ausklingt): kein Knacken
    if (!wasActive) {
      this.env1.v = this.env2.v = this.env3.v = 0;
      this.f1.reset();
      this.f2.reset();
      this.n = 0;
      this.osc[OSC_A].start(k.a, () => this.random());
      this.osc[OSC_B].start(k.b, () => this.random());
      this.subPh = 0;
    }
    this.env1.gate();
    this.env2.gate();
    this.env3.gate();
    this.lfoSeed = (seed * 7919) | 0;
    const lfos = e.lfos;
    for (let i = 0; i < 3; i++) {
      // Frei laufend: Phase aus der Engine-Zeit, damit alle Stimmen im Gleichschritt schwingen
      this.lfoPh[i] = lfos[i].retrig ? 0 : (e.time / sr) * e.lfoHz(lfos[i]);
    }
  }

  /** Legato/Slide: ohne neuen Anschlag auf p gleiten */
  glideTo(p: number, seconds: number): void {
    this.target = p;
    this.glideLeft = Math.max(1, seconds * this.eng.sr);
  }

  release(): void {
    this.gated = false;
    this.note = -1;
    this.env1.release();
    this.env2.release();
    this.env3.release();
  }

  /** Wird gerade für eine andere Note ausgeblendet */
  get isKilled(): boolean {
    return this.kill > 0;
  }

  /** Stimme wird gebraucht: in ~3 ms ausblenden */
  steal(): void {
    this.gated = false;
    this.note = -1;
    this.kill = 1;
  }

  render(L: Float32Array, R: Float32Array, from: number, to: number): void {
    for (let b = from; b < to; b += BLOCK) {
      const end = Math.min(to, b + BLOCK);
      const len = end - b;
      this.control(len);
      if (!this.active) return;
      this.audio(L, R, b, end);
      if (!this.active) return;
      this.n += len;
    }
  }

  /** Modulation und Einstellungen für den nächsten Block */
  private control(len: number): void {
    const e = this.eng, k = e.p, sr = e.sr;
    if (this.glideLeft > 0) {
      const step = Math.min(1, len / this.glideLeft);
      this.pitch += (this.target - this.pitch) * step;
      this.glideLeft -= len;
    } else this.pitch = this.target;
    const t = this.n / sr;
    // Quellen
    const src = this.src;
    src[0] = this.env2.v;
    src[1] = this.env3.v;
    const lfos = e.lfos;
    const acc = this.acc;
    acc.fill(0);
    // LFO-Tempo kann selbst moduliert sein: dafür die Werte des vorigen Blocks nehmen
    const used = e.lfoUsed;
    for (let i = 0; i < 3; i++) {
      if (!used[i]) continue;
      const l = lfos[i];
      const fade = l.fade > 0 ? Math.min(1, t / l.fade) : 1;
      src[2 + i] = lfoShape(l.shape, this.lfoPh[i], this.lfoSeed + i * 1013) * fade;
    }
    src[5] = this.vel;
    src[6] = this.target / 60 - 1;
    src[7] = this.rand;
    for (let i = 0; i < 4; i++) src[8 + i] = k.macros[i];
    const slots = e.slots;
    for (let i = 0; i < slots.length; i += 3) acc[slots[i + 1]] += slots[i + 2] * src[slots[i]];
    for (let i = 0; i < 3; i++) {
      if (!used[i]) continue;
      const rateMod = i === 0 ? acc[D.lfo1Rate] : i === 1 ? acc[D.lfo2Rate] : 0;
      this.lfoPh[i] += (e.lfoHz(lfos[i]) * (rateMod ? Math.pow(4, rateMod) : 1) * len) / sr;
    }

    const pitch = this.pitch + acc[D.pitch] * 24;
    // Oszillatoren
    const A = k.a, B = k.b;
    if (A.on) this.osc[OSC_A].setup(A, e.tables[OSC_A], mtof(pitch + A.oct * 12 + A.semi + A.fine / 100 + acc[D.aPitch] * 24), A.pos + acc[D.aPos], clamp01(A.detune + acc[D.aDetune]), clamp01(A.level + acc[D.aLevel]), A.pan, sr);
    if (B.on) this.osc[OSC_B].setup(B, e.tables[OSC_B], mtof(pitch + B.oct * 12 + B.semi + B.fine / 100 + acc[D.bPitch] * 24), B.pos + acc[D.bPos], clamp01(B.detune + acc[D.bDetune]), clamp01(B.level + acc[D.bLevel]), B.pan, sr);
    this.fmAmt = k.fmMode === 'off' || !A.on || !B.on ? 0 : clamp01(k.fm + acc[D.fm]);
    this.subLvl = k.sub.on ? clamp01(k.sub.level + acc[D.sub]) : 0;
    this.subInc = mtof(pitch + k.sub.oct * 12) / sr;
    this.noiseLvl = k.noise.on ? clamp01(k.noise.level + acc[D.noise]) : 0;
    // Filter
    const keyOct = (pitch - 60) / 12;
    this.fOn1 = k.f1.on;
    this.fOn2 = k.f2.on;
    if (k.f1.on) this.setupFilter(this.f1, k.f1, keyOct, acc[D.f1Cut], acc[D.f1Reso], acc[D.f1Drive]);
    if (k.f2.on) this.setupFilter(this.f2, k.f2, keyOct, acc[D.f2Cut], acc[D.f2Reso], 0);
    // Pegel
    const velGain = 1 - k.vel * (1 - this.vel);
    this.gain = 0.3 * velGain * Math.max(0, 1 + acc[D.amp]) * e.outGain;
    const pan = Math.max(-1, Math.min(1, acc[D.pan]));
    this.panL = pan > 0 ? 1 - pan : 1;
    this.panR = pan < 0 ? 1 + pan : 1;
  }

  private setupFilter(f: Filter, s: KFilter, keyOct: number, cutMod: number, resoMod: number, driveMod: number): void {
    const sr = this.eng.sr;
    const oct = s.env * this.env2.v + s.key * keyOct + cutMod * 6;
    const fc = Math.min(sr * 0.45, Math.max(20, s.cutoff * Math.pow(2, oct)));
    f.setup(s.type, fc, s.reso + resoMod, clamp01(s.drive + driveMod), sr);
  }

  private audio(L: Float32Array, R: Float32Array, from: number, to: number): void {
    const k = this.eng.p;
    const len = to - from;
    const bl = this.bl, br = this.br, bm = this.bm;
    bl.fill(0, 0, len);
    br.fill(0, 0, len);
    const A = this.osc[OSC_A], B = this.osc[OSC_B];
    const fm = this.fmAmt, ring = k.fmMode === 'ring';
    // B zuerst: liefert die Mono-Summe für FM/Ring an A. Je Unisono-Stimme eine enge Schleife
    // über den Block (Phase in einer lokalen Variable), das ist auf dem Handy deutlich schneller.
    if (k.b.on) {
      const t0 = B.t0, t1 = B.t1, ff = B.ff, size = B.size;
      const toBus = !ring;
      if (fm > 0) bm.fill(0, 0, len);
      for (let u = 0; u < B.n; u++) {
        let ph = B.ph[u];
        const inc = B.inc[u], gl = B.gl[u], gr = B.gr[u];
        for (let i = 0; i < len; i++) {
          const x = ph * size;
          const j = x | 0;
          const fr = x - j;
          const s0 = t0[j] + (t0[j + 1] - t0[j]) * fr;
          const s = s0 + (t1[j] + (t1[j + 1] - t1[j]) * fr - s0) * ff;
          ph += inc;
          if (ph >= 1) ph -= 1;
          if (toBus) {
            bl[i] += s * gl;
            br[i] += s * gr;
          }
          if (fm > 0) bm[i] += s;
        }
        B.ph[u] = ph;
      }
      if (fm > 0) {
        const nb = 1 / B.n;
        for (let i = 0; i < len; i++) bm[i] *= nb;
      }
    }
    if (k.a.on) {
      const t0 = A.t0, t1 = A.t1, ff = A.ff, size = A.size;
      for (let u = 0; u < A.n; u++) {
        let ph = A.ph[u];
        const inc = A.inc[u], gl = A.gl[u], gr = A.gr[u];
        if (fm > 0 && ring) {
          for (let i = 0; i < len; i++) {
            const x = ph * size;
            const j = x | 0;
            const fr = x - j;
            const s0 = t0[j] + (t0[j + 1] - t0[j]) * fr;
            const s = (s0 + (t1[j] + (t1[j + 1] - t1[j]) * fr - s0) * ff) * (fm * bm[i] + 1 - fm);
            ph += inc;
            if (ph >= 1) ph -= 1;
            bl[i] += s * gl;
            br[i] += s * gr;
          }
        } else if (fm > 0) {
          const d = fm * 0.5;
          for (let i = 0; i < len; i++) {
            let rp = ph + d * bm[i];
            rp -= Math.floor(rp);
            const x = rp * size;
            const j = x | 0;
            const fr = x - j;
            const s0 = t0[j] + (t0[j + 1] - t0[j]) * fr;
            const s = s0 + (t1[j] + (t1[j + 1] - t1[j]) * fr - s0) * ff;
            ph += inc;
            if (ph >= 1) ph -= 1;
            bl[i] += s * gl;
            br[i] += s * gr;
          }
        } else {
          for (let i = 0; i < len; i++) {
            const x = ph * size;
            const j = x | 0;
            const fr = x - j;
            const s0 = t0[j] + (t0[j + 1] - t0[j]) * fr;
            const s = s0 + (t1[j] + (t1[j + 1] - t1[j]) * fr - s0) * ff;
            ph += inc;
            if (ph >= 1) ph -= 1;
            bl[i] += s * gl;
            br[i] += s * gr;
          }
        }
        A.ph[u] = ph;
      }
    }
    if (this.subLvl > 0) {
      const g = this.subLvl * 0.7, inc = this.subInc, shape = k.sub.shape;
      let ph = this.subPh;
      for (let i = 0; i < len; i++) {
        const s = (shape === 'sine' ? Math.sin(2 * Math.PI * ph) : shape === 'tri' ? 1 - 4 * Math.abs(ph - 0.5) : ph < 0.5 ? 0.8 : -0.8) * g;
        ph += inc;
        if (ph >= 1) ph -= 1;
        bl[i] += s;
        br[i] += s;
      }
      this.subPh = ph;
    }
    if (this.noiseLvl > 0) {
      const nc = 0.02 + k.noise.color * k.noise.color * 0.98;
      const g = this.noiseLvl * (1.4 - k.noise.color * 0.6);
      let lp = this.noiseLp;
      for (let i = 0; i < len; i++) {
        lp += (this.random() * 2 - 1 - lp) * nc;
        bl[i] += lp * g;
        br[i] += lp * g;
      }
      this.noiseLp = lp;
    }
    const serial = k.serial, bal = k.balance;
    const f1 = this.f1, f2 = this.f2, fOn1 = this.fOn1, fOn2 = this.fOn2;
    const env1 = this.env1, env2 = this.env2, env3 = this.env3;
    const gL = this.gain * this.panL, gR = this.gain * this.panR;
    const killStep = 1 / (0.003 * this.eng.sr);
    for (let i = 0; i < len; i++) {
      let l = bl[i], r = br[i];
      // Filter: seriell F1 → F2 oder parallel gemischt
      if (fOn1 && fOn2) {
        if (serial) {
          f1.run(l, r);
          f2.run(f1.outL, f1.outR);
          l = f2.outL;
          r = f2.outR;
        } else {
          f1.run(l, r);
          f2.run(l, r);
          l = f1.outL * (1 - bal) + f2.outL * bal;
          r = f1.outR * (1 - bal) + f2.outR * bal;
        }
      } else if (fOn1) {
        f1.run(l, r);
        l = f1.outL;
        r = f1.outR;
      } else if (fOn2) {
        f2.run(l, r);
        l = f2.outL;
        r = f2.outR;
      }
      let a = env1.next();
      env2.next();
      env3.next();
      if (this.kill > 0) {
        this.kill -= killStep;
        a *= Math.max(0, this.kill);
        if (this.kill <= 0) {
          this.active = false;
          return;
        }
      }
      L[from + i] += l * a * gL;
      R[from + i] += r * a * gR;
      if (env1.stage === 0) {
        this.active = false;
        return;
      }
    }
  }
}
const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

/** Ein Notenereignis für den Arpeggiator */
interface Held {
  p: number;
  v: number;
  order: number;
}

export class KolossEngine {
  p: KolossParams;
  readonly voices: Voice[] = [];
  /** Modulationsmatrix kompiliert: [quelle, ziel, menge] je aktivem Platz (nur Stimmen-Ziele) */
  slots: number[] = [];
  tables: Table[] = [];
  lfos: KLfo[] = [];
  /** Welche LFOs die Matrix überhaupt nutzt (die anderen rechnen nicht) */
  lfoUsed = [false, false, false];
  /** Samples seit Beginn (freie LFOs, Arpeggiator) */
  time = 0;
  outGain = 1;
  /** Höchstzahl Stimmen wegen Rechenlast (Live-Worklet senkt sie bei Überlast) */
  polyCap = POLY_MAX;
  /** Effekte klingen noch nach (Live: so lange weiterrechnen) */
  private fxLeft = 0;
  private fx: FxChain;
  private fxMods: FxMods = { dist: 0, chorus: 0, delay: 0, reverb: 0 };
  private seed = 1;
  /** Gehaltene Tasten (Mono-Legato und Arpeggiator) */
  private held: Held[] = [];
  private order = 0;
  /** Arpeggiator: nächster Schritt (Samples), Schrittzähler, klingende Arp-Noten */
  private arpNext = 0;
  private arpStep = 0;
  private arpPlaying: { p: number; off: number }[] = [];
  private arpRun = false;
  private arpRnd = 12345;

  constructor(
    p: KolossParams,
    readonly sr: number,
    public bpm = 120,
  ) {
    this.p = p;
    for (let i = 0; i < POLY_MAX + 4; i++) this.voices.push(new Voice(this));
    this.fx = new FxChain(sr);
    this.setParams(p);
  }

  /** Neue Einstellungen (Knopf gedreht); klingende Stimmen übernehmen sie sofort */
  setParams(p: KolossParams): void {
    this.p = p;
    this.tables = [getTable(p.a.table), getTable(p.b.table)];
    this.lfos = [p.lfo1, p.lfo2, p.lfo3];
    this.outGain = Math.pow(10, p.level / 20);
    const s: number[] = [];
    const g: FxMods = { dist: 0, chorus: 0, delay: 0, reverb: 0 };
    for (const m of p.mods) {
      if (m.src === 'none' || m.dst === 'none' || !m.amt) continue;
      if (m.dst.startsWith('g_')) {
        // Globale Ziele (Effekte) folgen nur den Makros
        const mi = ['m1', 'm2', 'm3', 'm4'].indexOf(m.src);
        if (mi < 0) continue;
        const key = m.dst.slice(2) as keyof FxMods;
        g[key] += m.amt * p.macros[mi];
        continue;
      }
      s.push(SRC_INDEX[m.src], D[m.dst], m.amt);
    }
    this.slots = s;
    this.lfoUsed = [0, 1, 2].map((i) => p.mods.some((m) => m.src === `lfo${i + 1}` && m.dst !== 'none' && m.amt !== 0));
    this.fxMods = g;
    if (!p.arp.on && this.arpRun) this.stopArp();
  }

  lfoHz(l: KLfo): number {
    const beats = l.sync > 0 ? SYNC[l.sync].beats : 0;
    return beats > 0 ? this.bpm / 60 / beats : l.rate;
  }

  /** Klingende Stimmen (ohne ausblendende) */
  get liveVoices(): number {
    let n = 0;
    for (const v of this.voices) if (v.active && !v.isKilled) n++;
    return n;
  }

  /** Effekte klingen nach der letzten Stimme noch nach */
  get fxActive(): boolean {
    return this.fxLeft > 0;
  }

  /** Klingt noch etwas (Stimmen, gehaltene Arp-Tasten)? Effekt-Ausklang nicht mitgezählt */
  get busy(): boolean {
    if (this.held.length > 0 || this.arpPlaying.length > 0) return true;
    for (const v of this.voices) if (v.active) return true;
    return false;
  }

  noteOn(p: number, vel: number): void {
    this.held = this.held.filter((h) => h.p !== p);
    this.held.push({ p, v: vel, order: this.order++ });
    if (this.p.arp.on) {
      if (!this.arpRun) {
        this.arpRun = true;
        this.arpStep = 0;
        this.arpNext = this.time;
      }
      return;
    }
    this.play(p, vel);
  }

  noteOff(p: number): void {
    this.held = this.held.filter((h) => h.p !== p);
    if (this.p.arp.on) {
      if (!this.held.length) this.stopArp();
      return;
    }
    if (this.p.mono) {
      const v = this.voices.find((x) => x.active && x.gated);
      if (!v || v.note !== p) return;
      // Zur zuletzt noch gehaltenen Taste zurückgleiten
      if (this.held.length) {
        const back = this.held[this.held.length - 1];
        v.glideTo(back.p, this.p.glide);
        v.note = back.p;
      } else v.release();
      return;
    }
    for (const v of this.voices) if (v.active && v.gated && v.note === p) v.release();
  }

  /** Slide-Note: alle gehaltenen Stimmen gleiten in seconds auf p */
  slide(p: number, seconds: number): void {
    for (const v of this.voices) if (v.active && v.gated) v.glideTo(p, seconds);
  }

  allOff(): void {
    this.held = [];
    this.stopArp();
    for (const v of this.voices) if (v.active) v.release();
  }

  private stopArp(): void {
    this.arpRun = false;
    for (const a of this.arpPlaying) this.release(a.p);
    this.arpPlaying = [];
  }

  private release(p: number): void {
    for (const v of this.voices) if (v.active && v.gated && v.note === p) v.release();
  }

  /** Eine Stimme anschlagen (nach Mono/Poly-Regeln und Stimmenzahl) */
  private play(p: number, vel: number): void {
    const k = this.p;
    if (k.mono) {
      const v = this.voices.find((x) => x.active && !x.isKilled);
      if (v && v.gated) {
        // Legato: nicht neu anschlagen, nur gleiten
        v.glideTo(p, k.glide);
        v.note = p;
        return;
      }
      for (const x of this.voices) if (x.active && x !== v) x.steal();
      (v ?? this.free()).start(p, vel, this.seed++);
      return;
    }
    // Gleiche Taste noch gehalten (Arp, Doppelanschlag): alte loslassen
    for (const x of this.voices) if (x.active && x.gated && x.note === p) x.release();
    const live = this.voices.filter((x) => x.active && !x.isKilled);
    if (live.length >= Math.min(k.poly, this.polyCap)) {
      // Älteste losgelassene Stimme zuerst, sonst die älteste überhaupt
      const rel = live.filter((x) => !x.gated);
      const pool = rel.length ? rel : live;
      let old = pool[0];
      for (const x of pool) if (x.age < old.age) old = x;
      old.steal();
    }
    this.free().start(p, vel, this.seed++);
  }

  private free(): Voice {
    const v = this.voices.find((x) => !x.active);
    if (v) return v;
    // Alle Plätze belegt (auch ausblendende): älteste sofort übernehmen
    let old = this.voices[0];
    for (const x of this.voices) if (x.age < old.age) old = x;
    old.active = false;
    return old;
  }

  private arpTick(): void {
    const a = this.p.arp;
    const beats = SYNC[a.rate].beats || 0.25;
    const step = (beats * 60 * this.sr) / this.bpm;
    // Klingende Arp-Noten nach ihrer Länge loslassen
    if (this.arpPlaying.length) {
      const keep: { p: number; off: number }[] = [];
      for (const n of this.arpPlaying) {
        if (n.off <= this.time) this.release(n.p);
        else keep.push(n);
      }
      this.arpPlaying = keep;
    }
    if (!this.arpRun || !this.held.length || this.time < this.arpNext) return;
    const notes = this.arpNotes();
    const len = Math.max(1, notes.length);
    const i = this.arpStep;
    let pick: Held[];
    if (a.mode === 'chord') pick = notes;
    else if (a.mode === 'random') {
      this.arpRnd = (Math.imul(this.arpRnd, 1103515245) + 12345) >>> 0;
      pick = [notes[(this.arpRnd >>> 8) % len]];
    } else if (a.mode === 'down') pick = [notes[len - 1 - (i % len)]];
    else if (a.mode === 'updown') {
      const cyc = Math.max(1, len * 2 - 2);
      const j = i % cyc;
      pick = [notes[j < len ? j : cyc - j]];
    } else pick = [notes[i % len]];
    const gate = step * a.gate;
    for (const n of pick) {
      if (!n) continue;
      this.play(n.p, n.v);
      this.arpPlaying.push({ p: n.p, off: this.time + gate });
    }
    this.arpStep++;
    // Swing: jeder zweite Schritt kommt später
    const sw = a.swing * step;
    this.arpNext += this.arpStep % 2 ? step + sw : step - sw;
    if (this.arpNext <= this.time) this.arpNext = this.time + 1;
  }

  /** Gehaltene Tasten über die Oktaven, sortiert bzw. in Spielreihenfolge */
  private arpNotes(): Held[] {
    const a = this.p.arp;
    const base = a.mode === 'order' ? [...this.held].sort((x, y) => x.order - y.order) : [...this.held].sort((x, y) => x.p - y.p);
    const out: Held[] = [];
    for (let o = 0; o < a.oct; o++) for (const h of base) if (h.p + o * 12 <= 127) out.push({ ...h, p: h.p + o * 12 });
    return out;
  }

  /** Stereo in L/R ab from bis to rechnen (überschreibt) */
  render(L: Float32Array, R: Float32Array, from: number, to: number): void {
    L.fill(0, from, to);
    R.fill(0, from, to);
    for (let b = from; b < to; b += BLOCK) {
      const end = Math.min(to, b + BLOCK);
      if (this.p.arp.on || this.arpPlaying.length) this.arpTick();
      for (const v of this.voices) if (v.active) v.render(L, R, b, end);
      this.time += end - b;
    }
    if (this.busy) this.fxLeft = Math.ceil(this.tail() * this.sr) + this.sr * 0.05;
    else this.fxLeft -= to - from;
    this.fx.process(L, R, from, to, this.p.fx, this.bpm, this.fxMods);
  }

  /** Effekt-Ausklang in s */
  tail(): number {
    return fxTail(this.p.fx, this.bpm);
  }
}

/** Notenereignis für das Offline-Rechnen */
interface Ev {
  at: number;
  kind: 0 | 1 | 2; // aus, an, slide
  p: number;
  v: number;
  dur: number;
}

/** Höchstens so lange klingt etwas nach der letzten Note nach (s) */
const MAX_TAIL = 14;

/**
 * Noten eines MIDI-Clips mit dem KOLOSS zu Stereo-Audio (Länge samt Ausklang). Läuft im Web
 * Worker; Noten in Ticks ab Pattern-Anfang.
 */
export function renderKoloss(notes: readonly Note[], p: KolossParams, bpm: number, sr: number): [Float32Array, Float32Array] {
  const sec = (t: number) => ticksToSec(t, bpm);
  const ev: Ev[] = [];
  for (const n of notes) {
    if (n.m) continue;
    if (n.s) ev.push({ at: Math.round(sec(n.t) * sr), kind: 2, p: n.p, v: 0, dur: Math.max(0.005, sec(n.d)) });
    else {
      ev.push({ at: Math.round(sec(n.t) * sr), kind: 1, p: n.p, v: n.v / 127, dur: 0 });
      ev.push({ at: Math.max(Math.round(sec(n.t) * sr) + 1, Math.round(sec(n.t + n.d) * sr)), kind: 0, p: n.p, v: 0, dur: 0 });
    }
  }
  // Gleichzeitig: erst loslassen, dann anschlagen, dann gleiten (wie der kleine Synth)
  ev.sort((a, b) => a.at - b.at || a.kind - b.kind);
  const eng = new KolossEngine(p, sr, bpm);
  const lastAt = ev.length ? ev[ev.length - 1].at : 0;
  const fxTailN = Math.ceil(eng.tail() * sr);
  let cap = lastAt + Math.ceil((p.env1.r * 1.3 + 0.05) * sr) + fxTailN + sr;
  let L = new Float32Array(cap), R = new Float32Array(cap);
  const grow = (n: number) => {
    if (n <= cap) return;
    cap = Math.max(n, Math.ceil(cap * 1.5));
    const nl = new Float32Array(cap), nr = new Float32Array(cap);
    nl.set(L);
    nr.set(R);
    L = nl;
    R = nr;
  };
  let pos = 0;
  for (const e of ev) {
    if (e.at > pos) {
      grow(e.at);
      eng.render(L, R, pos, e.at);
      pos = e.at;
    }
    if (e.kind === 1) eng.noteOn(e.p, e.v);
    else if (e.kind === 0) eng.noteOff(e.p);
    else eng.slide(e.p, e.dur);
  }
  // Ausklingen: bis keine Stimme mehr spielt, dann den Effekt-Ausklang
  const limit = lastAt + MAX_TAIL * sr;
  const chunk = 2048;
  while (eng.busy && pos < limit) {
    grow(pos + chunk);
    eng.render(L, R, pos, pos + chunk);
    pos += chunk;
  }
  const end = Math.min(limit, pos + fxTailN);
  while (pos < end) {
    const n = Math.min(chunk, end - pos);
    grow(pos + n);
    eng.render(L, R, pos, pos + n);
    pos += n;
  }
  // Stille am Ende abschneiden
  let last = pos;
  while (last > lastAt && Math.abs(L[last - 1]) < 1e-5 && Math.abs(R[last - 1]) < 1e-5) last--;
  return [L.slice(0, last), R.slice(0, last)];
}
