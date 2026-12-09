// Hochwertige Abtastraten-Umrechnung (Polyphasen-FIR, gefenstertes Sinc mit Kaiser-Fenster).
//
// Nötig, weil Chrome einen Puffer mit fremder Rate in der AudioBufferSourceNode nur linear
// interpoliert: 44,1-kHz-Material in einem 48-kHz-Kontext verlor bei 10 kHz 1,5 dB und hatte
// Verzerrungen von -20 dB, bei 15 kHz -3,4 dB und -11 dB. Betrifft Sessions und Backups, die auf
// einem Gerät mit anderer Rate entstanden sind. Hier wird beim Laden einmal sauber umgerechnet
// (Rest unter -90 dB im Durchlassbereich). Gespeichert bleibt das Original.
//
// Reine Rechnung ohne Web Audio, damit testbar. Lange Aufnahmen werden in Stücken gerechnet und
// geben zwischendurch den Haupt-Thread frei.

/** Halbe Filterlänge in Eingangs-Samples (je Ausgangssample 2 × HALF Multiplikationen) */
export const HALF = 32;
const BETA = 10;
/** Höchstens so viele Phasen; bei krummen Verhältnissen wird auf die nächste Phase gerundet */
const MAX_PHASES = 4096;

function gcd(a: number, b: number): number {
  while (b) [a, b] = [b, a % b];
  return a;
}

/** Modifizierte Bessel-Funktion 0. Ordnung (für das Kaiser-Fenster) */
function bessel0(x: number): number {
  let sum = 1, term = 1;
  for (let k = 1; k < 40; k++) {
    term *= (x / (2 * k)) ** 2;
    sum += term;
    if (term < 1e-12 * sum) break;
  }
  return sum;
}

interface Plan {
  /** Exaktes Verhältnis: Ausgang i liegt bei Eingang i * step / phases; 0 = krummes Verhältnis */
  step: number;
  phases: number;
  /** phases Zeilen zu je 2 * HALF Koeffizienten (Eingang n - HALF + 1 … n + HALF) */
  taps: Float32Array;
}

function plan(from: number, to: number): Plan {
  const g = gcd(Math.round(from), Math.round(to));
  let phases = Math.round(to) / g;
  let step = Math.round(from) / g;
  if (phases > MAX_PHASES || !Number.isInteger(from) || !Number.isInteger(to)) {
    // Krummes Verhältnis: feines Phasenraster, die Phase wird je Sample gerundet
    step = 0;
    phases = MAX_PHASES;
  }
  // Grenzfrequenz relativ zur Eingangsrate. Beim Heruntertakten etwas tiefer, damit der
  // Übergangsbereich vor der neuen Nyquist-Grenze liegt (sonst spiegelt sich Inhalt darüber zurück)
  const fc = to >= from ? 0.96 : (to / from) * 0.91;
  const w = 2 * HALF;
  const taps = new Float32Array(phases * w);
  const norm = bessel0(BETA);
  for (let p = 0; p < phases; p++) {
    const frac = p / phases;
    let sum = 0;
    for (let j = 0; j < w; j++) {
      // Abstand des Eingangssamples (n - HALF + 1 + j) zum Ausgangszeitpunkt n + frac
      const u = j - HALF + 1 - frac;
      const x = fc * u;
      const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
      const r = u / HALF;
      const win = Math.abs(r) >= 1 ? 0 : bessel0(BETA * Math.sqrt(1 - r * r)) / norm;
      const v = fc * sinc * win;
      taps[p * w + j] = v;
      sum += v;
    }
    // Gleichanteil exakt 1, damit der Pegel nicht schwankt
    for (let j = 0; j < w; j++) taps[p * w + j] /= sum;
  }
  return { step, phases, taps };
}

const yieldThread = () => new Promise<void>((r) => setTimeout(r, 0));

/**
 * Rechnet ein Signal von Rate `from` auf `to` um. Länge: round(len * to / from). Mit
 * `chunk` wird nach so vielen Ausgangssamples kurz der Thread freigegeben.
 */
export async function resample(x: Float32Array, from: number, to: number, chunk = 1 << 16): Promise<Float32Array> {
  if (from === to) return x.slice();
  const { step, phases, taps } = plan(from, to);
  const w = 2 * HALF;
  const outLen = Math.max(1, Math.round((x.length * to) / from));
  const y = new Float32Array(outLen);
  const len = x.length;
  const ratio = from / to;
  for (let start = 0; start < outLen; start += chunk) {
    const end = Math.min(outLen, start + chunk);
    for (let i = start; i < end; i++) {
      let n: number, row: number;
      if (step) {
        const pos = i * step;
        n = Math.floor(pos / phases);
        row = (pos - n * phases) * w;
      } else {
        const t = i * ratio;
        n = Math.floor(t);
        let ph = Math.round((t - n) * phases);
        if (ph === phases) {
          ph = 0;
          n++;
        }
        row = ph * w;
      }
      const first = n - HALF + 1;
      let acc = 0;
      if (first >= 0 && first + w <= len) {
        for (let j = 0; j < w; j++) acc += x[first + j] * taps[row + j];
      } else {
        for (let j = 0; j < w; j++) {
          const k = first + j;
          if (k >= 0 && k < len) acc += x[k] * taps[row + j];
        }
      }
      y[i] = acc;
    }
    if (end < outLen) await yieldThread();
  }
  return y;
}

/** AudioBuffer auf die Rate des Kontexts bringen (unverändert zurück, wenn sie schon passt). */
export async function resampleBuffer(buf: AudioBuffer, rate: number): Promise<AudioBuffer> {
  if (buf.sampleRate === rate) return buf;
  const chans: Float32Array[] = [];
  for (let c = 0; c < buf.numberOfChannels; c++) chans.push(await resample(buf.getChannelData(c), buf.sampleRate, rate));
  const out = new AudioBuffer({ length: chans[0].length, numberOfChannels: chans.length, sampleRate: rate });
  chans.forEach((d, c) => out.copyToChannel(d as Float32Array<ArrayBuffer>, c));
  return out;
}
