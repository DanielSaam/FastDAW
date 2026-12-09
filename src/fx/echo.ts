// TAPE ECHO: Bandecho mit Rückkopplung. Das Signal läuft wie bei der Bandschleife immer wieder
// am Wiedergabekopf vorbei und wird dabei jedes Mal dumpfer, dünner und etwas gesättigt.
//
//   in ─┬─ (+) ─ Delay ─ HP ─ TONE ─ Band-Sättigung ─┬─ wet ─┬─ out
//       │   └──────────── FEEDBACK ──────────────────┘       │
//       └──────────────────────── dry ───────────────────────┘
//
// WOW/FLUTTER moduliert die Verzögerungszeit mit zwei langsamen Schwingungen (Gleichlauf-
// schwankungen des Bandes). Über 100 % Feedback schaukelt sich das Echo auf, die Sättigung hält
// es aber im Zaum, wie bei der echten Bandschleife. SYNC rastet die Zeit auf Notenwerte zum Tempo.
import type { FxDef, FxProcessor } from './types';
import { HEADROOM, makeCurve, tapeShape } from './shaper';

/** Notenwerte für SYNC in Schlägen (Viertel = 1). 0 = FREI (Zeit vom Knopf) */
export const ECHO_SYNC: { label: string; beats: number }[] = [
  { label: 'FREI', beats: 0 },
  { label: '1/4', beats: 1 },
  { label: '1/8.', beats: 0.75 },
  { label: '1/8', beats: 0.5 },
  { label: '1/16', beats: 0.25 },
];

export const ECHO_MAX_DELAY = 2;
export const ECHO_MAX_TAIL = 10;
/** Gleichlaufschwankungen bei WOW 100 %: Hub der Verzögerung in s */
const WOW_DEPTH = 0.0022;
const FLUTTER_DEPTH = 0.00035;

/** Verzögerungszeit in s für die Reglerstellung, mit SYNC passend zum Tempo. */
export function echoTime(p: Record<string, number>, bpm: number): number {
  const sync = ECHO_SYNC[Math.round(p.sync)] ?? ECHO_SYNC[0];
  const t = sync.beats > 0 && bpm > 0 ? (60 / bpm) * sync.beats : p.time / 1000;
  return Math.min(ECHO_MAX_DELAY - 0.01, Math.max(0.01, t));
}

/** Zeit in s, bis die Wiederholungen um 60 dB abgeklungen sind (über 100 % REPEAT: nie, dann gedeckelt). */
export function echoTail(p: Record<string, number>, bpm: number): number {
  if (p.mix <= 0) return 0;
  const t = echoTime(p, bpm);
  const fb = p.feedback / 100;
  if (fb <= 0.001) return t;
  if (fb >= 0.99) return ECHO_MAX_TAIL;
  return Math.min(ECHO_MAX_TAIL, t * Math.ceil(Math.log(0.001) / Math.log(fb)));
}

let curve: Float32Array<ArrayBuffer> | null = null;

class EchoProcessor implements FxProcessor {
  readonly input: GainNode;
  readonly output: GainNode;
  private sum: GainNode;
  private delay: DelayNode;
  private hp: BiquadFilterNode;
  private lp: BiquadFilterNode;
  private drive: GainNode;
  private shaper: WaveShaperNode;
  private fb: GainNode;
  private wet: GainNode;
  private dry: GainNode;
  private wow: GainNode;
  /** LFOs für Wow und Flutter, laufen bis dispose() */
  private lfos: OscillatorNode[] = [];
  private flutter: GainNode;
  private params: Record<string, number> = {};
  private bpm = 120;
  private smooth = false;

  constructor(private ctx: BaseAudioContext) {
    this.input = ctx.createGain();
    this.output = ctx.createGain();
    this.sum = ctx.createGain();
    this.delay = ctx.createDelay(ECHO_MAX_DELAY);
    this.hp = ctx.createBiquadFilter();
    this.hp.type = 'highpass';
    this.hp.frequency.value = 140;
    this.hp.Q.value = 0.5;
    this.lp = ctx.createBiquadFilter();
    this.lp.type = 'lowpass';
    this.lp.Q.value = 0.5;
    // Sättigung im Bandweg: Pegel in die Kennlinie, dahinter wieder zurück
    this.drive = ctx.createGain();
    this.drive.gain.value = 2 / HEADROOM;
    this.shaper = ctx.createWaveShaper();
    curve ??= makeCurve((u) => tapeShape(u, 0.1));
    this.shaper.curve = curve;
    const makeup = ctx.createGain();
    makeup.gain.value = 0.5;
    this.fb = ctx.createGain();
    this.wet = ctx.createGain();
    this.dry = ctx.createGain();
    this.input.connect(this.sum).connect(this.delay).connect(this.hp).connect(this.lp).connect(this.drive).connect(this.shaper).connect(makeup);
    makeup.connect(this.fb).connect(this.sum);
    makeup.connect(this.wet).connect(this.output);
    this.input.connect(this.dry).connect(this.output);
    // Wow (langsam) und Flutter (schnell) als Modulation der Verzögerungszeit
    const lfo = (hz: number) => {
      const o = ctx.createOscillator();
      o.frequency.value = hz;
      const g = ctx.createGain();
      g.gain.value = 0;
      o.connect(g).connect(this.delay.delayTime);
      o.start();
      this.lfos.push(o);
      return g;
    };
    this.wow = lfo(0.55);
    this.flutter = lfo(6.3);
  }

  dispose(): void {
    for (const o of this.lfos) {
      o.stop();
      o.disconnect();
    }
    // Rückkopplung auftrennen, sonst hält sich die Schleife selbst
    this.fb.disconnect();
    this.input.disconnect();
    this.output.disconnect();
  }

  setTempo(bpm: number): void {
    if (bpm === this.bpm) return;
    this.bpm = bpm;
    if (Math.round(this.params.sync ?? 0) > 0) this.apply(this.params, this.smooth);
  }

  apply(p: Record<string, number>, smooth: boolean): void {
    this.params = { ...p };
    this.smooth = smooth;
    const now = this.ctx.currentTime;
    const set = (a: AudioParam, v: number, tc = 0.02) => (smooth ? a.setTargetAtTime(v, now, tc) : (a.value = v));
    // Zeit gleitet langsam wie beim Drehen am Bandgeschwindigkeits-Regler (Tonhöhe zieht mit)
    set(this.delay.delayTime, echoTime(p, this.bpm), 0.08);
    set(this.fb.gain, p.feedback / 100);
    set(this.lp.frequency, Math.min(p.tone, this.ctx.sampleRate * 0.45));
    const w = p.wow / 100;
    set(this.wow.gain, w * WOW_DEPTH);
    set(this.flutter.gain, w * FLUTTER_DEPTH);
    const mix = p.mix / 100;
    set(this.wet.gain, Math.sin((mix * Math.PI) / 2));
    set(this.dry.gain, Math.cos((mix * Math.PI) / 2));
  }
}

export const ECHO: FxDef = {
  type: 'echo',
  name: 'TAPE ECHO',
  short: 'ECHO',
  description: 'Bandecho: dumpfer werdende Wiederholungen, Wow/Flutter, Tempo-Sync',
  category: 'space',
  plate: '#6b7a5a',
  ink: '#f1ecd8',
  wide: true,
  params: [
    { id: 'time', label: 'TIME', min: 20, max: 1500, def: 375, log: true, step: 1, unit: 'ms', color: '#e0b43c' },
    { id: 'feedback', label: 'REPEAT', min: 0, max: 110, def: 35, step: 1, unit: '%', color: '#c8302a' },
    { id: 'tone', label: 'TONE', min: 800, max: 10000, def: 3500, log: true, step: 10, unit: 'Hz', color: '#d8d4c8' },
    { id: 'wow', label: 'WOW/FLUT', min: 0, max: 100, def: 25, step: 1, unit: '%', color: '#2b2d31' },
    { id: 'mix', label: 'MIX', min: 0, max: 100, def: 100, step: 1, unit: '%', color: '#2b2d31', ends: ['DRY', 'WET'] },
    { id: 'sync', label: 'SYNC', min: 0, max: ECHO_SYNC.length - 1, def: 0, options: ECHO_SYNC.map((s) => s.label) },
  ],
  tail: echoTail,
  create: (ctx) => new EchoProcessor(ctx),
};
