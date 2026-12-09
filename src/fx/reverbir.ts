// Impulsantworten für den Hall, rein rechnerisch erzeugt (kein Sample, keine Datei). Reine
// Mathematik ohne Web Audio, damit testbar. Der Hall selbst (ConvolverNode) steckt in reverb.ts.
//
//   PLATE   Hallplatte: sofort dicht, kein Erstreflexionsmuster, helle, glatte Fahne
//   SPRING  Federhall: in kurzen Abständen wiederkehrende "Drips" (dispersive Chirps), mittig-dünn
//   ROOM    Raum: einzelne frühe Reflexionen, dann eine weichere, dunklere Fahne
//
// Hohe Frequenzen klingen schneller ab als tiefe (wie bei echten Platten und Räumen): Das Rauschen
// läuft durch einen Tiefpass, dessen Eckfrequenz mit der Zeit fällt.

export const REVERB_TYPES = ['PLATE', 'SPRING', 'ROOM'] as const;

/** Länger als das wird die Impulsantwort nie (Speicher und Rechenzeit des Convolvers) */
export const MAX_IR_SECONDS = 8;

/** Länge der Impulsantwort für eine Nachhallzeit (RT60 in s): kurz nach -60 dB abschneiden. */
export function irLength(decay: number, sampleRate: number): number {
  const s = Math.min(MAX_IR_SECONDS, Math.max(0.2, decay * 1.1 + 0.05));
  return Math.ceil(s * sampleRate);
}

/** Kleiner, reproduzierbarer Zufallsgenerator (gleiche Einstellung = gleicher Klang, auch im Export). */
export function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return ((s >>> 0) / 4294967296) * 2 - 1;
  };
}

/** Hüllkurve: nach decay Sekunden ist der Pegel um 60 dB gefallen. */
export function decayEnvelope(t: number, decay: number): number {
  return Math.pow(10, (-3 * t) / decay);
}

interface Voice {
  noise: () => number;
  /** Zustand des Tiefpasses */
  lp: number;
  /** Zustand des Hochpasses (nur Feder) */
  hp: number;
}

/**
 * Erzeugt eine Stereo-Impulsantwort. type = Index in REVERB_TYPES, decay = RT60 in s.
 * Links und rechts sind unkorreliert, damit der Hall breit klingt.
 */
export function generateIr(type: number, decay: number, sampleRate: number): [Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>] {
  const len = irLength(decay, sampleRate);
  const out: [Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>] = [new Float32Array(len), new Float32Array(len)];
  const kind = REVERB_TYPES[Math.round(type)] ?? 'PLATE';
  for (let ch = 0; ch < 2; ch++) {
    const v: Voice = { noise: rng(0x9e3779b1 + ch * 7919 + Math.round(type) * 104729), lp: 0, hp: 0 };
    const data = out[ch];
    if (kind === 'SPRING') spring(data, decay, sampleRate, v, ch);
    else if (kind === 'ROOM') room(data, decay, sampleRate, v, ch);
    else plate(data, decay, sampleRate, v);
  }
  return out;
}

/** Koeffizient eines Einpol-Tiefpasses für eine Eckfrequenz */
function onePole(hz: number, sampleRate: number): number {
  return 1 - Math.exp((-2 * Math.PI * Math.min(hz, sampleRate * 0.45)) / sampleRate);
}

function plate(data: Float32Array, decay: number, sr: number, v: Voice): void {
  // Höhen fallen in etwa halb so schneller Zeit wie das ganze Signal
  for (let i = 0; i < data.length; i++) {
    const t = i / sr;
    const cutoff = 1200 + 14000 * Math.exp(-t / (decay * 0.35));
    v.lp += onePole(cutoff, sr) * (v.noise() - v.lp);
    // Der allererste Moment ist bei der Platte leicht weich (Einschwingen der Platte, ~2 ms)
    const attack = Math.min(1, t / 0.002);
    data[i] = v.lp * decayEnvelope(t, decay) * attack;
  }
}

function room(data: Float32Array, decay: number, sr: number, v: Voice, ch: number): void {
  // Diffuse Fahne setzt nach ~12 ms ein und schwillt kurz an
  const onset = 0.012;
  for (let i = 0; i < data.length; i++) {
    const t = i / sr;
    const cutoff = 600 + 7000 * Math.exp(-t / (decay * 0.3));
    v.lp += onePole(cutoff, sr) * (v.noise() - v.lp);
    const swell = t < onset ? 0 : Math.min(1, (t - onset) / 0.025);
    data[i] = v.lp * decayEnvelope(t, decay) * swell * 0.8;
  }
  // Frühe Reflexionen: Wände, Decke, Boden, links und rechts versetzt
  const taps = [0.0043, 0.0071, 0.0089, 0.0117, 0.0151, 0.0193, 0.0236, 0.0291, 0.0347, 0.0419];
  const r = rng(4242 + ch);
  for (const [k, t0] of taps.entries()) {
    const t = t0 * (ch ? 1.07 : 1) + r() * 0.0006;
    const i = Math.round(t * sr);
    if (i < data.length) data[i] += (r() > 0 ? 1 : -1) * 0.9 * Math.pow(0.82, k) * decayEnvelope(t, decay);
  }
}

function spring(data: Float32Array, decay: number, sr: number, v: Voice, ch: number): void {
  // Zwei Federn unterschiedlicher Länge (links/rechts): Laufzeit ~ 33 bzw. 41 ms
  const period = ch ? 0.041 : 0.033;
  const lpCoef = onePole(4200, sr);
  const hpCoef = onePole(180, sr);
  for (let i = 0; i < data.length; i++) {
    const t = i / sr;
    // Grundrauschen der Feder, dünn und mittig
    let x = v.noise() * 0.35;
    // Drip: zu Beginn jeder Laufzeit ein Chirp, hohe Frequenzen kommen zuerst an (Dispersion)
    const tp = t % period;
    const n = Math.floor(t / period);
    if (tp < 0.018) {
      // Momentanfrequenz fällt von ~3,5 kHz auf 260 Hz; phase ist ihr Integral
      const phase = 2 * Math.PI * (260 * tp + (3200 * 0.006 * (1 - Math.exp(-tp / 0.006))));
      x += Math.sin(phase) * Math.exp(-tp / 0.008) * (n === 0 ? 0.4 : 1);
    }
    v.lp += lpCoef * (x - v.lp);
    v.hp += hpCoef * (v.lp - v.hp);
    data[i] = (v.lp - v.hp) * decayEnvelope(t, decay);
  }
}
