// AudioWorklet: spielt ein Instrument live (MIDI-Keyboard, Klaviatur der Piano Roll). Rechnet mit
// denselben Stimmen wie die Clips (synth.ts), damit Spielen und Abspielen gleich klingen.
// Nachrichten: { inst, sample? } stellt das Instrument ein, { on: p, v } / { off: p } spielen,
// { panic: true } beendet alles, { bpm } setzt das Tempo (Arpeggiator, Sync).
// { on, v, hold } spielt eine Taste, die schon losgelassen ist: nach hold Sekunden gerechnetem
// Audio kommt das Loslassen von selbst (erster Anschlag, während der Worklet noch lud).
// Der große Synth (KOLOSS) ist eine eigene Engine mit Stimmen, Arpeggiator und Effekten; er
// rechnet stereo. Die kleinen Instrumente rechnen mono (auf beide Kanäle kopiert).
import { type Instrument, isKoloss } from './instrument';
import { KolossEngine } from './koloss/engine';
import { POLY_MAX } from './koloss/params';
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
  /** Mit on: nach so vielen Sekunden Audio selbst loslassen */
  hold?: number;
  panic?: boolean;
  bpm?: number;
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
  private bufR = new Float32Array(128);
  private koloss: KolossEngine | null = null;
  private bpm = 120;
  /** Rechenlast: Millisekunden im process() je Messfenster (Date.now, gemittelt über viele Aufrufe) */
  private loadMs = 0;
  private loadFrames = 0;
  /** Selbst loszulassende Tasten: [Taste, verbleibende Samples] */
  private holds: [number, number][] = [];

  constructor() {
    super();
    this.port.onmessage = (e: MessageEvent<Msg>) => this.handle(e.data);
  }

  private get mono(): boolean {
    return !!this.inst && this.inst.synth.mono;
  }

  private handle(m: Msg): void {
    if (m.bpm) {
      this.bpm = m.bpm;
      if (this.koloss) this.koloss.bpm = m.bpm;
    }
    if (m.inst) {
      const wasKoloss = !!this.koloss;
      this.inst = m.inst;
      if (m.sample !== undefined) this.sample = m.sample;
      if (isKoloss(m.inst)) {
        if (this.koloss) this.koloss.setParams(m.inst.koloss);
        else this.koloss = new KolossEngine(m.inst.koloss, sampleRate, this.bpm);
      } else if (wasKoloss) {
        this.koloss!.allOff();
        this.koloss = null;
      }
    }
    // Neuer Anschlag oder Loslassen derselben Taste: ein geplantes Loslassen entfällt
    if (m.on !== undefined || m.off !== undefined) {
      const p = m.on ?? m.off;
      this.holds = this.holds.filter((h) => h[0] !== p);
    }
    if (m.on !== undefined && m.hold !== undefined) this.holds.push([m.on, Math.max(1, m.hold * sampleRate)]);
    if (m.panic) {
      this.holds = [];
      for (const v of this.voices) v.voice.release();
      this.held = [];
      this.koloss?.allOff();
    }
    if (this.koloss) {
      if (m.on !== undefined) this.koloss.noteOn(m.on, (m.v ?? 100) / 127);
      if (m.off !== undefined) this.koloss.noteOff(m.off);
      return;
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
    if (this.holds.length) {
      for (const h of this.holds) h[1] -= out.length;
      for (const h of this.holds) if (h[1] <= 0) this.handle({ off: h[0] });
    }
    if (this.koloss) return this.processKoloss(outputs[0]);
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

  /**
   * KOLOSS live: Stereo. Wird es dem Audio-Thread zu viel (schwaches Handy, viele Stimmen mit
   * Unisono), sinkt die Stimmenzahl, bis die Last wieder passt; die ältesten Töne enden dann.
   */
  private processKoloss(out: Float32Array[]): boolean {
    const k = this.koloss!;
    const l = out[0];
    const r = out[1] ?? this.bufR;
    if (!k.busy && !k.fxActive) {
      l.fill(0);
      r.fill(0);
      return true;
    }
    const t0 = Date.now();
    k.render(l, r, 0, l.length);
    if (!out[1]) for (let i = 0; i < l.length; i++) l[i] = (l[i] + r[i]) * 0.5;
    this.loadMs += Date.now() - t0;
    this.loadFrames += l.length;
    // Etwa alle 0,5 s: Anteil der Echtzeit, der fürs Rechnen draufging
    if (this.loadFrames >= sampleRate / 2) {
      const load = this.loadMs / ((this.loadFrames / sampleRate) * 1000);
      if (load > 0.55) k.polyCap = Math.max(2, Math.min(k.polyCap, k.liveVoices) - 1);
      else if (load < 0.25 && k.polyCap < POLY_MAX) k.polyCap++;
      this.loadMs = 0;
      this.loadFrames = 0;
    }
    return true;
  }
}

registerProcessor('live-synth', LiveSynthProcessor);
