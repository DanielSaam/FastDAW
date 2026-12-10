// Time-Stretching ohne Tonhöhenänderung (wie "Warp" in Ableton), rein rechnerisch und offline.
//
// TONES: WSOLA (Waveform Similarity Overlap-Add). Kurze Hann-Fenster werden im Ausgabetakt
// überlappend addiert; die Leseposition im Original folgt dem Stretch-Faktor und wird je Fenster
// um bis zu ±12 ms verschoben, damit die Wellenform an die vorige nahtlos anschließt. Gut für
// Flächen, Bass, Gesang und Melodien.
//
// BEATS: wie der Beats-Modus in Ableton. Das Material wird an Transienten (Anschlägen) in Scheiben
// geschnitten, jede Scheibe beginnt exakt an ihrer neuen Position im Takt und wird für sich
// gestretcht. So verschmieren Kicks und Snares nicht und bleiben genau im Raster.
//
// Stereo: die Fensterlage wird auf der Mono-Summe gesucht und für alle Kanäle gleich benutzt,
// so bleibt das Stereobild stabil.

export type WarpMode = 'beats' | 'tones';

export interface StretchOptions {
  mode: WarpMode;
  sampleRate: number;
}

/** Hann-Fenster (periodisch): bei 50 % Überlappung summiert es sich exakt zu 1 */
function hann(n: number): Float32Array {
  const w = new Float32Array(n);
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
  return w;
}

/** Fensterlänge ~46 ms als Zweierpotenz (2048 bei 44,1/48 kHz) */
export function frameSize(sampleRate: number): number {
  return 2 ** Math.round(Math.log2(sampleRate * 0.046));
}

function monoSum(chs: readonly Float32Array[]): Float32Array {
  if (chs.length === 1) return chs[0];
  const len = chs[0].length;
  const m = new Float32Array(len);
  for (const c of chs) for (let i = 0; i < len; i++) m[i] += c[i];
  const g = 1 / chs.length;
  for (let i = 0; i < len; i++) m[i] *= g;
  return m;
}

/** Mittelwert über je d Samples: grobes Tiefpass + Dezimierung für die schnelle Fenstersuche */
function decimate(x: Float32Array, d: number): Float32Array {
  const out = new Float32Array(Math.ceil(x.length / d));
  for (let j = 0; j < out.length; j++) {
    let s = 0;
    const end = Math.min(x.length, (j + 1) * d);
    for (let i = j * d; i < end; i++) s += x[i];
    out[j] = s / d;
  }
  return out;
}

interface Ctx {
  chs: readonly Float32Array[];
  mono: Float32Array;
  dec: Float32Array;
  d: number;
  n: number;
  win: Float32Array;
  tol: number;
}

function makeCtx(chs: readonly Float32Array[], sampleRate: number): Ctx {
  const mono = monoSum(chs);
  const d = Math.max(1, Math.round(sampleRate / 11025));
  const n = frameSize(sampleRate);
  return { chs, mono, dec: decimate(mono, d), d, n, win: hann(n), tol: Math.round(sampleRate * 0.012) };
}

/** Kreuzkorrelation von x ab a und ab b über len Samples (außerhalb von x zählt 0) */
function corr(x: Float32Array, a: number, b: number, len: number): number {
  let s = 0;
  const lo = Math.max(0, -a, -b);
  const hi = Math.min(len, x.length - a, x.length - b);
  for (let i = lo; i < hi; i++) s += x[a + i] * x[b + i];
  return s;
}

/**
 * Sucht die Fensterlage p (Fenstermitte im Original) in nominal ± tol, die am besten an die
 * natürliche Fortsetzung des vorigen Fensters (want) anschließt. Erst grob auf dem dezimierten
 * Signal, dann samplegenau in der Nähe des Treffers.
 */
function bestPos(c: Ctx, nominal: number, want: number, lo: number, hi: number): number {
  const half = c.n >> 2; // verglichen wird die mittlere Hälfte des Fensters
  const from = Math.max(lo, nominal - c.tol);
  const to = Math.min(hi, nominal + c.tol);
  if (to <= from) return Math.max(lo, Math.min(hi, nominal));
  const dl = Math.max(1, Math.round((2 * half) / c.d));
  const dw = Math.round((want - half) / c.d);
  let best = nominal;
  let bestV = -Infinity;
  for (let p = from; p <= to; p += c.d) {
    const v = corr(c.dec, dw, Math.round((p - half) / c.d), dl);
    if (v > bestV) {
      bestV = v;
      best = p;
    }
  }
  const coarse = best;
  bestV = -Infinity;
  for (let p = Math.max(from, coarse - c.d); p <= Math.min(to, coarse + c.d); p++) {
    const v = corr(c.mono, want - half, p - half, 2 * half);
    if (v > bestV) {
      bestV = v;
      best = p;
    }
  }
  return best;
}

/**
 * WSOLA für den Bereich [from, …) des Originals: erzeugt outLen Samples je Kanal, die das Material
 * ab from um factor gedehnt wiedergeben. Samples vor `from` und außerhalb des Originals zählen als
 * fehlend (Gewicht 0), nicht als Stille: so bleibt der Anschlag am Anfang unverfälscht und nichts
 * vom vorigen Schlag schmiert hinein. Das erste Fenster liegt fest auf `from`.
 */
function wsola(c: Ctx, from: number, outLen: number, factor: number): Float32Array[] {
  const { n, win, chs } = c;
  const hop = n >> 1;
  const len = chs[0].length;
  const out = chs.map(() => new Float32Array(outLen));
  const wsum = new Float32Array(outLen);
  // Fenster k hat seine Mitte bei Ausgabe k*hop; Fenster 0 liegt genau auf `from`
  let prev = from;
  const frames = Math.ceil(outLen / hop) + 1;
  for (let k = 0; k < frames; k++) {
    const nominal = from + Math.round((k * hop) / factor);
    const p = k === 0 ? from : bestPos(c, nominal, prev + hop, from, len - 1);
    prev = p;
    const o0 = k * hop - (n >> 1);
    const i0 = p - (n >> 1);
    const a = Math.max(0, -o0, from - i0);
    const b = Math.min(n, outLen - o0, len - i0);
    for (let i = a; i < b; i++) {
      const w = win[i];
      wsum[o0 + i] += w;
      for (let ch = 0; ch < chs.length; ch++) out[ch][o0 + i] += w * chs[ch][i0 + i];
    }
  }
  for (let i = 0; i < outLen; i++) {
    const s = wsum[i];
    if (s > 1e-6 && Math.abs(s - 1) > 1e-6) {
      const g = 1 / s;
      for (const o of out) o[i] *= g;
    }
  }
  return out;
}

/**
 * Anschläge im Signal (Sample-Positionen, aufsteigend, die erste immer 0). Energie-Fluss des
 * höhenbetonten Signals (1. Ableitung) in 256er-Blöcken, mit adaptiver Schwelle und mindestens
 * minGap Sekunden Abstand.
 */
export function detectOnsets(mono: Float32Array, sampleRate: number, minGap = 0.06): number[] {
  const hop = Math.max(64, Math.round(sampleRate / 187.5)); // 256 bei 48 kHz
  const frames = Math.floor(mono.length / hop);
  const le = new Float32Array(frames);
  for (let j = 0; j < frames; j++) {
    let e = 0;
    let prev = j * hop > 0 ? mono[j * hop - 1] : 0;
    for (let i = j * hop; i < (j + 1) * hop; i++) {
      const v = mono[i];
      const dv = v - prev;
      e += dv * dv + 0.25 * v * v;
      prev = v;
    }
    le[j] = Math.log10(e / hop + 1e-10);
  }
  const flux = new Float32Array(frames);
  for (let j = 1; j < frames; j++) flux[j] = Math.max(0, le[j] - Math.max(le[j - 1], j > 1 ? le[j - 2] : -10));
  let mean = 0;
  for (const f of flux) mean += f;
  mean /= Math.max(1, frames);
  let vr = 0;
  for (const f of flux) vr += (f - mean) ** 2;
  const sd = Math.sqrt(vr / Math.max(1, frames));
  // Mindestens +3 dB Energiesprung und deutlich über dem Grundrauschen der Kurve
  const thr = Math.max(0.3, mean + 1.5 * sd);
  const gap = Math.round((minGap * sampleRate) / hop);
  const out = [0];
  let last = -gap;
  for (let j = 1; j < frames - 1; j++) {
    if (flux[j] < thr || flux[j] < flux[j - 1] || flux[j] < flux[j + 1]) continue;
    // Anfangs gibt es kein Davor: der Start ist ohnehin Scheibe 0
    if (j * hop < minGap * sampleRate) continue;
    if (j - last < gap) continue;
    last = j;
    out.push(refineOnset(mono, j * hop, hop));
  }
  return out;
}

/**
 * Genaue Lage des Anschlags im Block ab `at`: erstes Sample, dessen Änderung ein Viertel der
 * stärksten Änderung im Block erreicht (die Blöcke sind ~5 ms grob, Drums brauchen < 1 ms).
 */
function refineOnset(x: Float32Array, at: number, hop: number): number {
  const lo = Math.max(1, at - (hop >> 1));
  const hi = Math.min(x.length, at + hop);
  let peak = 0;
  for (let i = lo; i < hi; i++) peak = Math.max(peak, Math.abs(x[i] - x[i - 1]));
  for (let i = lo; i < hi; i++) if (Math.abs(x[i] - x[i - 1]) >= 0.25 * peak) return i;
  return at;
}

/** Ausgabe exakt len Samples lang: abschneiden oder mit Stille auffüllen */
function fit(x: Float32Array, len: number): Float32Array {
  if (x.length === len) return x;
  const o = new Float32Array(len);
  o.set(x.subarray(0, Math.min(len, x.length)));
  return o;
}

/**
 * Dehnt (factor > 1) oder staucht (factor < 1) die Kanäle zeitlich, die Tonhöhe bleibt.
 * Ergebnislänge = round(Eingangslänge * factor).
 */
export function stretch(channels: readonly Float32Array[], factor: number, opts: StretchOptions): Float32Array[] {
  const len = channels[0]?.length ?? 0;
  const outLen = Math.max(1, Math.round(len * factor));
  if (!len) return channels.map(() => new Float32Array(outLen));
  if (Math.abs(factor - 1) < 1e-6) return channels.map((c) => c.slice());
  const c = makeCtx(channels, opts.sampleRate);
  if (opts.mode === 'tones') return wsola(c, 0, outLen, factor).map((x) => fit(x, outLen));

  // BEATS: Scheiben an den Anschlägen, jede an ihre exakt skalierte Position
  const xf = Math.round(opts.sampleRate * 0.004); // Überblendung zwischen den Scheiben
  const onsets = detectOnsets(c.mono, opts.sampleRate);
  // Schnitt knapp vor den Anschlag, damit die Einblendung vor dem Transienten fertig ist; der
  // Anschlag selbst landet exakt auf seiner skalierten Position
  const cuts = onsets.map((s, i) => (i === 0 ? 0 : Math.max(0, s - xf)));
  const pos = onsets.map((s, i) => (i === 0 ? 0 : Math.max(0, Math.round(s * factor) - (s - cuts[i]))));
  const out = channels.map(() => new Float32Array(outLen));
  for (let i = 0; i < cuts.length; i++) {
    const o0 = pos[i];
    const o1 = i + 1 < cuts.length ? pos[i + 1] : outLen;
    if (o1 <= o0) continue;
    const last = i + 1 >= cuts.length;
    // Über das Scheibenende hinaus weiterrechnen und in die nächste Scheibe hinein ausblenden
    const segLen = Math.min(outLen - o0, o1 - o0 + (last ? 0 : xf));
    const seg = wsola(c, cuts[i], segLen, factor);
    const fadeIn = i === 0 ? 0 : Math.min(xf, segLen);
    for (let ch = 0; ch < out.length; ch++) {
      const s = seg[ch];
      const o = out[ch];
      for (let k = 0; k < segLen; k++) {
        let g = 1;
        if (k < fadeIn) g = k / fadeIn;
        if (!last && k >= o1 - o0) g *= 1 - (k - (o1 - o0)) / xf;
        o[o0 + k] += g * s[k];
      }
    }
  }
  return out;
}
