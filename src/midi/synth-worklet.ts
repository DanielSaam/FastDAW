// AudioWorklet: spielt ein Instrument live (MIDI-Keyboard, Klaviatur der Piano Roll). Rechnet mit
// denselben Stimmen wie die Clips (synth.ts), damit Spielen und Abspielen gleich klingen.
// Nachrichten: { inst, sample? } stellt das Instrument ein, { on: p, v } / { off: p } spielen,
// { panic: true } beendet alles.
import type { Instrument } from './instrument';
import { type LiveVoice, type SampleData, createVoice } from './synth';

declare const sampleRate: number;
declare function registerProcessor(name: string, ctor: unknown): void;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: unknown);
}

interface Msg {
  inst?: Instrument;
  sample?: SampleData | null;
  on?: number;
  v?: number;
  off?: number;
  panic?: boolean;
}

/** Höchstens so viele Stimmen gleichzeitig (älteste fällt weg) */
const MAX_VOICES = 24;

class LiveSynthProcessor extends AudioWorkletProcessor {
  private inst: Instrument | null = null;
  private sample: SampleData | null = null;
  private voices: { p: number; voice: LiveVoice }[] = [];
  /** Mono: gehaltene Tasten in Anschlagreihenfolge (Loslassen gleitet zur vorigen zurück) */
  private held: number[] = [];
  private seed = 1;
  private buf = new Float32Array(128);

  constructor() {
    super();
    this.port.onmessage = (e: MessageEvent<Msg>) => this.handle(e.data);
  }

  private get mono(): boolean {
    return !!this.inst && this.inst.synth.mono;
  }

  private handle(m: Msg): void {
    if (m.inst) {
      this.inst = m.inst;
      if (m.sample !== undefined) this.sample = m.sample;
    }
    if (m.panic) {
      for (const v of this.voices) v.voice.release();
      this.held = [];
    }
    if (m.on !== undefined && this.inst) this.noteOn(m.on, (m.v ?? 100) / 127);
    if (m.off !== undefined) this.noteOff(m.off);
  }

  private noteOn(p: number, vel: number): void {
    const inst = this.inst!;
    if (this.mono) {
      const cur = this.held.length ? this.voices.find((v) => v.p !== -1 && !v.voice.done) : undefined;
      this.held = this.held.filter((x) => x !== p);
      this.held.push(p);
      if (cur) {
        // Legato: nicht neu anschlagen, sondern gleiten
        cur.voice.glideTo(p, inst.synth.glide);
        cur.p = p;
        return;
      }
    }
    const voice = createVoice(inst, sampleRate, vel, [{ at: 0, to: p, glide: 0 }], this.seed++, this.sample);
    if (!voice) return;
    this.voices.push({ p, voice });
    if (this.voices.length > MAX_VOICES) this.voices.shift();
  }

  private noteOff(p: number): void {
    if (this.mono) {
      this.held = this.held.filter((x) => x !== p);
      const cur = this.voices.find((v) => v.p === p);
      if (!cur) return;
      if (this.held.length) {
        const back = this.held[this.held.length - 1];
        cur.voice.glideTo(back, this.inst!.synth.glide);
        cur.p = back;
      } else {
        cur.voice.release();
        cur.p = -1;
      }
      return;
    }
    for (const v of this.voices) {
      if (v.p === p) {
        v.voice.release();
        v.p = -1;
      }
    }
  }

  process(_in: Float32Array[][], outputs: Float32Array[][]): boolean {
    const out = outputs[0][0];
    if (!out) return true;
    if (!this.voices.length) return true;
    if (this.buf.length !== out.length) this.buf = new Float32Array(out.length);
    const b = this.buf;
    b.fill(0);
    for (const v of this.voices) v.voice.render(b, 0, b.length);
    this.voices = this.voices.filter((v) => !v.voice.done);
    out.set(b);
    for (let c = 1; c < outputs[0].length; c++) outputs[0][c].set(b);
    return true;
  }
}

registerProcessor('live-synth', LiveSynthProcessor);
