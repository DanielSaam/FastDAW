// Klangerzeugung der eingebauten Instrumente: rechnet die Noten eines MIDI-Clips zu Audio.
// Reines TypeScript ohne Web Audio, damit derselbe Code im Web Worker (Wiedergabe), im Hauptthread
// (Vorhören einer Taste) und in Tests läuft und im Browser wie in der Desktop-App gleich klingt.
//
// Ablauf: buildVoices macht aus Noten Stimmen (Mono-Legato und Slide-Noten werden dabei zu
// Tonhöhenverläufen), renderVoices rechnet die Stimmen in einen Mono-Puffer.

import type { Instrument, SamplerParams, SynthParams, Wave } from './instrument';
import { type Note, ticksToSec } from './notes';

/** Tonhöhenänderung einer Stimme: ab at (s) in glide Sekunden auf die Tonhöhe to gleiten */
export interface PitchEvent {
  at: number;
  to: number;
  glide: number;
}

export interface Voice {
  /** Anschlag und Loslassen in s ab Pattern-Anfang */
  start: number;
  end: number;
  /** Anschlagstärke 0…1 */
  vel: number;
  /** Erstes Ereignis = Anfangston (at = start, glide 0) */
  pitch: PitchEvent[];
}

/** Ausklingzeit (s) nach dem Loslassen, die noch gerechnet wird */
export function tailOf(inst: Instrument): number {
  if (inst.kind === 'sampler' && inst.sampler) return inst.sampler.oneShot ? inst.sampler.duration : inst.sampler.release * 1.2;
  return inst.synth.release * 1.2 + 0.01;
}

/**
 * Noten zu Stimmen. Stumme Noten fallen weg. Mono: eine Note, die beginnt, solange die vorige noch
 * klingt, schlägt nicht neu an, sondern gleitet in glide Sekunden auf ihren Ton (Legato). Slide-
 * Noten schlagen nie an: alle Stimmen, die bei ihrem Beginn klingen, gleiten über die Länge der
 * Slide-Note auf deren Ton.
 */
export function buildVoices(notes: readonly Note[], bpm: number, mono: boolean, glide: number): Voice[] {
  const sec = (t: number) => ticksToSec(t, bpm);
  const play = notes.filter((n) => !n.m && !n.s).sort((a, b) => a.t - b.t || a.p - b.p);
  const slides = notes.filter((n) => !n.m && n.s).sort((a, b) => a.t - b.t);
  const voices: Voice[] = [];
  if (mono) {
    let cur: Voice | null = null;
    for (const n of play) {
      const s = sec(n.t), e = sec(n.t + n.d);
      if (cur && s < cur.end - 1e-9) {
        cur.pitch.push({ at: s, to: n.p, glide });
        cur.end = e;
      } else {
        cur = { start: s, end: e, vel: n.v / 127, pitch: [{ at: s, to: n.p, glide: 0 }] };
        voices.push(cur);
      }
    }
  } else {
    for (const n of play) voices.push({ start: sec(n.t), end: sec(n.t + n.d), vel: n.v / 127, pitch: [{ at: sec(n.t), to: n.p, glide: 0 }] });
  }
  for (const sl of slides) {
    const at = sec(sl.t);
    for (const v of voices) if (v.start <= at + 1e-9 && at < v.end) v.pitch.push({ at, to: sl.p, glide: Math.max(0.005, sec(sl.d)) });
  }
  for (const v of voices) v.pitch.sort((a, b) => a.at - b.at);
  return voices;
}

/** Tonhöhe (MIDI, gebrochen) einer Stimme zur Zeit t */
export function pitchAt(ev: readonly PitchEvent[], t: number): number {
  let cur = ev[0].to;
  for (let i = 1; i < ev.length; i++) {
    const e = ev[i];
    if (e.at > t) break;
    // Gleiten bis jetzt bzw. bis das nächste Ereignis übernimmt (das startet dann von hier)
    const next = ev[i + 1];
    const until = next && next.at <= t ? next.at : t;
    const k = e.glide > 0 ? Math.min(1, (until - e.at) / e.glide) : 1;
    cur += (e.to - cur) * k;
  }
  return cur;
}

/** Sample für den Sampler: Mono-Daten ab dem Ausschnitt */
export interface SampleData {
  data: Float32Array;
  sampleRate: number;
}

const BLOCK = 16;

/** Wie viele Frames die Stimmen samt Ausklang brauchen */
export function renderFrames(voices: readonly Voice[], inst: Instrument, sr: number): number {
  let end = 0;
  for (const v of voices) end = Math.max(end, v.end + tailOf(inst));
  return Math.ceil(end * sr);
}

/** Alle Stimmen in einen Mono-Puffer der Länge frames rechnen */
export function renderVoices(voices: readonly Voice[], inst: Instrument, sr: number, frames: number, sample?: SampleData | null): Float32Array {
  const out = new Float32Array(frames);
  if (inst.kind === 'sampler' && inst.sampler) {
    if (!sample) return out;
    voices.forEach((v) => renderSampleVoice(v, inst.sampler!, sample, sr, out));
  } else voices.forEach((v, i) => renderSynthVoice(v, inst.synth, sr, out, i + 1));
  return out;
}

/** Bequem: Noten direkt zu Audio (Länge samt Ausklang) */
export function renderNotes(notes: readonly Note[], inst: Instrument, bpm: number, sr: number, sample?: SampleData | null): Float32Array {
  const voices = buildVoices(notes, bpm, inst.kind === 'synth' && inst.synth.mono, inst.synth.glide);
  return renderVoices(voices, inst, sr, renderFrames(voices, inst, sr), sample);
}

function polyBlep(t: number, dt: number): number {
  if (t < dt) {
    t /= dt;
    return t + t - t * t - 1;
  }
  if (t > 1 - dt) {
    t = (t - 1) / dt;
    return t * t + t + t + 1;
  }
  return 0;
}

function osc(w: Wave, ph: number, dt: number): number {
  switch (w) {
    case 'saw':
      return 2 * ph - 1 - polyBlep(ph, dt);
    case 'square': {
      const ph2 = ph + 0.5 < 1 ? ph + 0.5 : ph - 0.5;
      return (ph < 0.5 ? 1 : -1) + polyBlep(ph, dt) - polyBlep(ph2, dt);
    }
    case 'tri':
      return 1 - 4 * Math.abs(ph - 0.5);
    default:
      return Math.sin(2 * Math.PI * ph);
  }
}

const mtof = (p: number) => 440 * Math.pow(2, (p - 69) / 12);

/** Zeitkonstante, die in t Sekunden auf -60 dB fällt */
const expCoef = (t: number, sr: number) => Math.exp(-6.9 / Math.max(1, t * sr));

function renderSynthVoice(v: Voice, s: SynthParams, sr: number, out: Float32Array, seed: number): void {
  const i0 = Math.max(0, Math.round(v.start * sr));
  const iOff = Math.max(i0 + 1, Math.round(v.end * sr));
  const iEnd = Math.min(out.length, iOff + Math.ceil(s.release * 1.2 * sr) + 1);
  const ratio2 = Math.pow(2, (s.semi2 + s.detune / 100) / 12);
  const velGain = 1 - s.vel * (1 - v.vel);
  const gain = 0.22 * velGain * Math.pow(10, s.level / 20);
  const atkStep = 1 / Math.max(1, s.attack * sr);
  const decC = expCoef(s.decay, sr);
  const relC = expCoef(s.release, sr);
  const fdecC = expCoef(s.fdecay, sr);
  const nyq = sr * 0.45;
  let ph1 = 0, ph2 = 0.25, phs = 0;
  let env = 0, fenv = 0;
  let stage: 0 | 1 | 2 = 0; // Attack, Decay/Sustain, Release
  let ic1 = 0, ic2 = 0, ic3 = 0, ic4 = 0;
  let rnd = (seed * 2654435761) >>> 0 || 1;
  const k = 2 - 2 * s.reso;
  let g: number, a1 = 0, a2 = 0, a3 = 0;
  let f = 0;
  for (let i = i0; i < iEnd; i++) {
    const n = i - i0;
    if (n % BLOCK === 0) {
      const t = i / sr;
      const p = pitchAt(v.pitch, t);
      f = mtof(p);
      const cutoff = Math.min(nyq, Math.max(20, s.cutoff * Math.pow(2, s.envAmt * fenv * (0.5 + 0.5 * v.vel) + (s.keytrack * (p - 60)) / 12)));
      g = Math.tan((Math.PI * cutoff) / sr);
      a1 = 1 / (1 + g * (g + k));
      a2 = g * a1;
      a3 = g * a2;
    }
    if (i === iOff && stage !== 2) stage = 2;
    // Hüllkurven
    if (stage === 0) {
      env += atkStep;
      fenv = Math.max(fenv, env);
      if (env >= 1) {
        env = 1;
        stage = 1;
      }
    } else if (stage === 1) {
      env = s.sustain + (env - s.sustain) * decC;
      fenv *= fdecC;
    } else {
      env *= relC;
      fenv *= fdecC;
      if (env < 1e-4) break;
    }
    const dt1 = f / sr;
    const dt2 = Math.min(0.5, dt1 * ratio2);
    let x = osc(s.wave1, ph1, dt1) * (1 - s.mix) + osc(s.wave2, ph2, dt2) * s.mix;
    if (s.sub > 0) x += Math.sin(2 * Math.PI * phs) * s.sub;
    if (s.noise > 0) {
      rnd ^= rnd << 13;
      rnd ^= rnd >>> 17;
      rnd ^= rnd << 5;
      x += ((rnd >>> 0) / 4294967296 - 0.5) * 2 * s.noise;
    }
    ph1 += dt1;
    if (ph1 >= 1) ph1 -= 1;
    ph2 += dt2;
    if (ph2 >= 1) ph2 -= 1;
    phs += dt1 * 0.5;
    if (phs >= 1) phs -= 1;
    // 24-dB-Tiefpass aus zwei SVF-Stufen (Trapez-Integration, stabil auch bei schnellen Änderungen)
    let v3 = x - ic2;
    let v1 = a1 * ic1 + a2 * v3;
    let v2 = ic2 + a2 * ic1 + a3 * v3;
    ic1 = 2 * v1 - ic1;
    ic2 = 2 * v2 - ic2;
    const y1 = v2;
    v3 = y1 - ic4;
    v1 = a1 * ic3 + a2 * v3;
    v2 = ic4 + a2 * ic3 + a3 * v3;
    ic3 = 2 * v1 - ic3;
    ic4 = 2 * v2 - ic4;
    out[i] += v2 * env * gain;
  }
}

function renderSampleVoice(v: Voice, s: SamplerParams, sample: SampleData, sr: number, out: Float32Array): void {
  const data = sample.data;
  const i0 = Math.max(0, Math.round(v.start * sr));
  const iOff = s.oneShot ? Infinity : Math.max(i0 + 1, Math.round(v.end * sr));
  const velGain = 0.5 + 0.5 * v.vel;
  const gain = velGain * Math.pow(10, s.level / 20);
  const atkStep = 1 / Math.max(1, s.attack * sr);
  const relC = expCoef(s.release, sr);
  const srRatio = sample.sampleRate / sr;
  let pos = 0;
  let env = 0;
  let rate = 1;
  for (let i = i0; i < out.length; i++) {
    const n = i - i0;
    if (n % BLOCK === 0) rate = Math.pow(2, (pitchAt(v.pitch, i / sr) - s.root) / 12) * srRatio;
    if (i >= iOff) {
      env *= relC;
      if (env < 1e-4) break;
    } else if (env < 1) env = Math.min(1, env + atkStep);
    const j = pos | 0;
    if (j + 1 >= data.length) break;
    const fr = pos - j;
    out[i] += (data[j] + (data[j + 1] - data[j]) * fr) * env * gain;
    pos += rate;
  }
}
