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
  voices.forEach((v, i) => renderVoice(v, inst, sr, out, i + 1, sample));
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

/**
 * Eine klingende Stimme, Sample für Sample gerechnet. Dieselbe Klasse spielt offline (Clip rechnen)
 * und live im AudioWorklet (Keyboard), damit beides gleich klingt. Tonhöhenereignisse in s ab
 * Anschlag; live kommen neue per glideTo dazu.
 */
export interface LiveVoice {
  /** Samples seit dem Anschlag */
  n: number;
  done: boolean;
  release(): void;
  glideTo(p: number, glide: number): void;
  /** Addiert die Stimme in out[from, to) */
  render(out: Float32Array, from: number, to: number): void;
}

export class SynthVoice implements LiveVoice {
  n = 0;
  done = false;
  private ratio2: number;
  private gain: number;
  private atkStep: number;
  private decC: number;
  private relC: number;
  private fdecC: number;
  private nyq: number;
  private ph1 = 0;
  private ph2 = 0.25;
  private phs = 0;
  private env = 0;
  private fenv = 0;
  private stage: 0 | 1 | 2 = 0;
  private ic1 = 0;
  private ic2 = 0;
  private ic3 = 0;
  private ic4 = 0;
  private rnd: number;
  private k: number;
  private a1 = 0;
  private a2 = 0;
  private a3 = 0;
  private f = 0;

  constructor(
    private s: SynthParams,
    private sr: number,
    private vel: number,
    readonly pitch: PitchEvent[],
    seed: number,
  ) {
    this.ratio2 = Math.pow(2, (s.semi2 + s.detune / 100) / 12);
    this.gain = 0.22 * (1 - s.vel * (1 - vel)) * Math.pow(10, s.level / 20);
    this.atkStep = 1 / Math.max(1, s.attack * sr);
    this.decC = expCoef(s.decay, sr);
    this.relC = expCoef(s.release, sr);
    this.fdecC = expCoef(s.fdecay, sr);
    this.nyq = sr * 0.45;
    this.rnd = (seed * 2654435761) >>> 0 || 1;
    this.k = 2 - 2 * s.reso;
  }

  release(): void {
    this.stage = 2;
  }

  glideTo(p: number, glide: number): void {
    this.pitch.push({ at: this.n / this.sr, to: p, glide });
  }

  render(out: Float32Array, from: number, to: number): void {
    const s = this.s, sr = this.sr;
    for (let i = from; i < to; i++) {
      if (this.n % BLOCK === 0) {
        const pt = pitchAt(this.pitch, this.n / sr);
        this.f = mtof(pt);
        const cutoff = Math.min(this.nyq, Math.max(20, s.cutoff * Math.pow(2, s.envAmt * this.fenv * (0.5 + 0.5 * this.vel) + (s.keytrack * (pt - 60)) / 12)));
        const g = Math.tan((Math.PI * cutoff) / sr);
        this.a1 = 1 / (1 + g * (g + this.k));
        this.a2 = g * this.a1;
        this.a3 = g * this.a2;
      }
      this.n++;
      // Hüllkurven
      if (this.stage === 0) {
        this.env += this.atkStep;
        this.fenv = Math.max(this.fenv, this.env);
        if (this.env >= 1) {
          this.env = 1;
          this.stage = 1;
        }
      } else if (this.stage === 1) {
        this.env = s.sustain + (this.env - s.sustain) * this.decC;
        this.fenv *= this.fdecC;
      } else {
        this.env *= this.relC;
        this.fenv *= this.fdecC;
        if (this.env < 1e-4) {
          this.done = true;
          return;
        }
      }
      const dt1 = this.f / sr;
      const dt2 = Math.min(0.5, dt1 * this.ratio2);
      let x = osc(s.wave1, this.ph1, dt1) * (1 - s.mix) + osc(s.wave2, this.ph2, dt2) * s.mix;
      if (s.sub > 0) x += Math.sin(2 * Math.PI * this.phs) * s.sub;
      if (s.noise > 0) {
        let r = this.rnd;
        r ^= r << 13;
        r ^= r >>> 17;
        r ^= r << 5;
        this.rnd = r;
        x += ((r >>> 0) / 4294967296 - 0.5) * 2 * s.noise;
      }
      this.ph1 += dt1;
      if (this.ph1 >= 1) this.ph1 -= 1;
      this.ph2 += dt2;
      if (this.ph2 >= 1) this.ph2 -= 1;
      this.phs += dt1 * 0.5;
      if (this.phs >= 1) this.phs -= 1;
      // 24-dB-Tiefpass aus zwei SVF-Stufen (Trapez-Integration, stabil auch bei schnellen Änderungen)
      const { a1, a2, a3 } = this;
      let v3 = x - this.ic2;
      let v1 = a1 * this.ic1 + a2 * v3;
      let v2 = this.ic2 + a2 * this.ic1 + a3 * v3;
      this.ic1 = 2 * v1 - this.ic1;
      this.ic2 = 2 * v2 - this.ic2;
      v3 = v2 - this.ic4;
      v1 = a1 * this.ic3 + a2 * v3;
      v2 = this.ic4 + a2 * this.ic3 + a3 * v3;
      this.ic3 = 2 * v1 - this.ic3;
      this.ic4 = 2 * v2 - this.ic4;
      out[i] += v2 * this.env * this.gain;
    }
  }
}

export class SampleVoice implements LiveVoice {
  n = 0;
  done = false;
  private released = false;
  private gain: number;
  private atkStep: number;
  private relC: number;
  private srRatio: number;
  private pos = 0;
  private env = 0;
  private rate = 1;

  constructor(
    private s: SamplerParams,
    private sample: SampleData,
    private sr: number,
    vel: number,
    readonly pitch: PitchEvent[],
  ) {
    this.gain = (0.5 + 0.5 * vel) * Math.pow(10, s.level / 20);
    this.atkStep = 1 / Math.max(1, s.attack * sr);
    this.relC = expCoef(s.release, sr);
    this.srRatio = sample.sampleRate / sr;
  }

  release(): void {
    // One-Shot spielt immer ganz aus
    if (!this.s.oneShot) this.released = true;
  }

  glideTo(p: number, glide: number): void {
    this.pitch.push({ at: this.n / this.sr, to: p, glide });
  }

  render(out: Float32Array, from: number, to: number): void {
    const data = this.sample.data;
    for (let i = from; i < to; i++) {
      if (this.n % BLOCK === 0) this.rate = Math.pow(2, (pitchAt(this.pitch, this.n / this.sr) - this.s.root) / 12) * this.srRatio;
      this.n++;
      if (this.released) {
        this.env *= this.relC;
        if (this.env < 1e-4) {
          this.done = true;
          return;
        }
      } else if (this.env < 1) this.env = Math.min(1, this.env + this.atkStep);
      const j = this.pos | 0;
      if (j + 1 >= data.length) {
        this.done = true;
        return;
      }
      const fr = this.pos - j;
      out[i] += (data[j] + (data[j + 1] - data[j]) * fr) * this.env * this.gain;
      this.pos += this.rate;
    }
  }
}

/** Neue Stimme des Instruments (null: Sampler ohne Sample) */
export function createVoice(inst: Instrument, sr: number, vel: number, pitch: PitchEvent[], seed: number, sample?: SampleData | null): LiveVoice | null {
  if (inst.kind === 'sampler' && inst.sampler) return sample ? new SampleVoice(inst.sampler, sample, sr, vel, pitch) : null;
  return new SynthVoice(inst.synth, sr, vel, pitch, seed);
}

/** Eine Stimme offline: anschlagen bei v.start, loslassen bei v.end, ausklingen lassen */
function renderVoice(v: Voice, inst: Instrument, sr: number, out: Float32Array, seed: number, sample?: SampleData | null): void {
  const rel = v.pitch.map((e) => ({ ...e, at: e.at - v.start }));
  const voice = createVoice(inst, sr, v.vel, rel, seed, sample);
  if (!voice) return;
  const i0 = Math.max(0, Math.round(v.start * sr));
  const iOff = Math.min(out.length, Math.max(i0 + 1, Math.round(v.end * sr)));
  voice.render(out, i0, iOff);
  if (voice.done) return;
  voice.release();
  voice.render(out, iOff, out.length);
}
