// Wavetables des KOLOSS: je Tabelle 17 Einzelzyklen (Frames), zwischen denen die Position
// überblendet. Alles wird beim ersten Gebrauch aus Formeln erzeugt (keine Samples), bandbegrenzt
// in Stufen je Oktave (Mipmaps), damit hohe Töne nicht falten.

export const FRAMES = 17;
/** Stufen: höchste Harmonische 512, 256, … 1 */
export const LEVELS = 10;
const TOP_H = 512;

export interface TableDef {
  name: string;
  /** Ein Zyklus bei Morph m (0…1), x in [0, 1) */
  wave: (x: number, m: number) => number;
}

const TAU = Math.PI * 2;
const sin = Math.sin;

function additive(x: number, amp: (h: number) => number, maxH = 64): number {
  let s = 0;
  for (let h = 1; h <= maxH; h++) {
    const a = amp(h);
    if (a) s += a * sin(TAU * h * x);
  }
  return s;
}

const saw = (x: number) => 1 - 2 * x;
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/** Formanten (Hz bei ~110 Hz Grundton) der Vokale A, E, I, O, U */
const VOWELS = [
  [800, 1150, 2900],
  [400, 1600, 2700],
  [300, 2300, 3000],
  [450, 800, 2830],
  [325, 700, 2530],
];

export const TABLES: TableDef[] = [
  {
    // Sinus → Dreieck → Säge → Rechteck → schmaler Puls
    name: 'ANALOG',
    wave: (x, m) => {
      const s = sin(TAU * x);
      const tri = 1 - 4 * Math.abs(((x + 0.25) % 1) - 0.5);
      const sq = x < 0.5 ? 1 : -1;
      const pw = x < 0.12 ? 1 : -0.14;
      const k = m * 4;
      if (k < 1) return lerp(s, tri, k);
      if (k < 2) return lerp(tri, saw(x), k - 1);
      if (k < 3) return lerp(saw(x), sq, k - 2);
      return lerp(sq, pw * 1.6, k - 3);
    },
  },
  {
    // Harmonische kommen nacheinander dazu (wie Zugriegel aufziehen)
    name: 'OBERTÖNE',
    wave: (x, m) => {
      const n = 1 + m * 40;
      return additive(x, (h) => (h <= n ? (h > n - 1 ? n - Math.floor(n) || 1 : 1) / Math.sqrt(h) : 0), 41);
    },
  },
  {
    // Pulsbreite 50 % → 4 %
    name: 'PULS',
    wave: (x, m) => {
      const w = 0.5 - m * 0.46;
      return (x < w ? 1 : -1) + (2 * w - 1);
    },
  },
  {
    // Säge durch Vokal-Formanten A → E → I → O → U
    name: 'VOKAL',
    wave: (x, m) => {
      const k = m * (VOWELS.length - 1);
      const i = Math.min(VOWELS.length - 2, Math.floor(k));
      const t = k - i;
      const f = VOWELS[i].map((v, j) => lerp(v, VOWELS[i + 1][j], t) / 110);
      return additive(x, (h) => {
        let a = 0;
        for (let j = 0; j < 3; j++) a += (j === 0 ? 1 : 0.6 / j) / (1 + ((h - f[j]) / (0.6 + f[j] * 0.12)) ** 2);
        return a / Math.sqrt(h);
      }, 48);
    },
  },
  {
    // Orgelregister: Grundton, Oktaven und Quinten werden nacheinander gezogen
    name: 'ORGEL',
    wave: (x, m) => {
      const bars = [1, 2, 3, 4, 6, 8, 10, 12, 16];
      let s = 0;
      bars.forEach((h, i) => {
        const on = Math.min(1, Math.max(0, m * bars.length - i + 1));
        s += (i === 0 ? 1 : on * 0.7) * sin(TAU * h * x);
      });
      return s;
    },
  },
  {
    // Spärliche hohe Teiltöne: Glas und Glocke
    name: 'GLAS',
    wave: (x, m) => {
      const parts = [1, 3, 7, 12, 17, 23, 31];
      return parts.reduce((s, h, i) => s + (i === 0 ? 1 : (0.25 + m * 0.75) * Math.pow(0.75, i)) * sin(TAU * h * x + i * m * 2), 0);
    },
  },
  {
    // Treppen-Säge: wenige Stufen = rau, digital
    name: 'DIGITAL',
    wave: (x, m) => {
      const steps = Math.round(lerp(32, 3, m));
      return saw(Math.floor(x * steps) / steps);
    },
  },
  {
    // Hard-Sync-Sweep: Säge eines geführten Oszillators mit wachsendem Verhältnis
    name: 'SYNC',
    wave: (x, m) => {
      const r = 1 + m * 6;
      return saw((x * r) % 1) * (1 - x * 0.3);
    },
  },
  {
    // Wavefolder: Sinus wird immer stärker gefaltet
    name: 'FALTUNG',
    wave: (x, m) => sin(sin(TAU * x) * (1 + m * 7)),
  },
  {
    // Phasenverzerrung: Sinus mit geknickter Phase wird zur Resonanz-Spitze
    name: 'KNICK',
    wave: (x, m) => {
      const d = 0.5 - m * 0.47;
      const ph = x < d ? (x / d) * 0.5 : 0.5 + ((x - d) / (1 - d)) * 0.5;
      return Math.cos(TAU * ph * (1 + m * 3)) * (1 - x);
    },
  },
];

const N = 2048;

/** Komplexe FFT in place (Radix 2); inverse ohne Normierung */
function fft(re: Float64Array, im: Float64Array, inverse: boolean): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((inverse ? 2 : -2) * Math.PI) / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const xr = re[b] * cr - im[b] * ci;
        const xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr;
        im[b] = im[a] - xi;
        re[a] += xr;
        im[a] += xi;
        const t = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = t;
      }
    }
  }
}

/** Länge der Stufe l (höchste Harmonische TOP_H >> l), mindestens 256 Punkte */
export const levelSize = (l: number) => Math.max(256, Math.min(N, (TOP_H >> l) * 8));

/** Eine Tabelle: frames[f][level] mit einem Zusatzpunkt am Ende (Interpolation ohne Umbruch) */
export type Table = Float32Array[][];

const cache = new Map<number, Table>();

export function getTable(i: number): Table {
  let t = cache.get(i);
  if (t) return t;
  const def = TABLES[Math.max(0, Math.min(TABLES.length - 1, i))];
  t = [];
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let f = 0; f < FRAMES; f++) {
    const m = f / (FRAMES - 1);
    for (let k = 0; k < N; k++) {
      re[k] = def.wave(k / N, m);
      im[k] = 0;
    }
    fft(re, im, false);
    const spec = { re: Float64Array.from(re), im: Float64Array.from(im) };
    const levels: Float32Array[] = [];
    let norm = 0;
    for (let l = 0; l < LEVELS; l++) {
      const size = levelSize(l);
      const hmax = Math.min(TOP_H >> l, size / 2 - 1);
      const r = new Float64Array(size), q = new Float64Array(size);
      for (let h = 1; h <= hmax; h++) {
        r[h] = spec.re[h];
        q[h] = spec.im[h];
        r[size - h] = spec.re[h];
        q[size - h] = -spec.im[h];
      }
      fft(r, q, true);
      const out = new Float32Array(size + 1);
      if (l === 0) {
        let peak = 0;
        for (let k = 0; k < size; k++) peak = Math.max(peak, Math.abs(r[k]));
        norm = peak > 1e-9 ? 1 / peak : 0;
      }
      for (let k = 0; k < size; k++) out[k] = r[k] * norm;
      out[size] = out[0];
      levels.push(out);
    }
    t.push(levels);
  }
  cache.set(i, t);
  return t;
}

/** Stufe für eine Grundfrequenz: so viele Harmonische wie unter Nyquist passen */
export function levelFor(freq: number, sr: number): number {
  const maxH = (sr * 0.47) / Math.max(1, freq);
  if (maxH >= TOP_H) return 0;
  const l = Math.ceil(Math.log2(TOP_H / Math.max(1, maxH)));
  return Math.min(LEVELS - 1, Math.max(0, l));
}

/** Ein Zyklus zum Zeichnen (Frontplatte): Position pos, n Punkte */
export function previewCycle(table: number, pos: number, n = 96): number[] {
  const t = getTable(table);
  const k = pos * (FRAMES - 1);
  const f0 = Math.min(FRAMES - 2, Math.floor(k));
  const fr = k - f0;
  const a = t[f0][2], b = t[f0 + 1][2];
  const size = a.length - 1;
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const j = Math.floor((i / n) * size);
    out.push(a[j] + (b[j] - a[j]) * fr);
  }
  return out;
}
