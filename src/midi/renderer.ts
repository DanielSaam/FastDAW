// Macht aus den MIDI-Clips der Instrument-Spuren hörbares Audio. Jeder MIDI-Clip bekommt einen
// Puffer unter midiBufferId(clip.id) in engine.buffers; ab da spielen ihn Web-Audio-Engine, native
// Engine, WAV-Export und Bounce wie jeden Audio-Clip. Ändern sich Noten, Instrument oder Tempo,
// wird im Web Worker neu gerechnet, und die Engine tauscht den Puffer während der Wiedergabe aus.
//
// Die gerechneten Puffer landen nie in IndexedDB: Sie entstehen beim Laden einer Session neu.

import type { AudioEngine } from '../audio/engine';
import { type Clip, type Project, type Track, midiBufferId } from '../model';
import { type Instrument, isKoloss, isPluginInstrument } from './instrument';
import { renderKoloss } from './koloss/engine';
import type { Note } from './notes';
import { type SampleData, type Voice, renderNotes, renderVoices, tailOf } from './synth';

interface Job {
  clipId: string;
  key: string;
  notes: Note[];
  inst: Instrument;
  bpm: number;
  sr: number;
  sample: SampleData | null;
}

/** Was das Klangergebnis bestimmt (ohne Lage des Clips auf der Timeline) */
function renderKey(c: Clip, inst: Instrument, bpm: number, sr: number): string {
  const i = isKoloss(inst) ? { k: 'k', s: inst.koloss } : inst.kind === 'sampler' && inst.sampler ? { k: 's', s: inst.sampler, g: inst.synth.glide, m: inst.synth.mono } : { k: 'y', s: inst.synth };
  return hash(JSON.stringify([c.midi!.notes, i, bpm, sr]));
}

/** FNV-1a, zweimal mit verschiedenem Startwert (64 Bit reichen gegen Zufallstreffer) */
function hash(s: string): string {
  let a = 0x811c9dc5, b = 0x01000193 ^ 0x5bd1e995;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x01000193 + 0x200);
  }
  return (a >>> 0).toString(36) + (b >>> 0).toString(36);
}

let worker: Worker | null | undefined;

function getWorker(): Worker | null {
  if (worker !== undefined) return worker;
  try {
    worker = typeof Worker === 'undefined' ? null : new Worker(new URL('./render-worker.ts', import.meta.url), { type: 'module' });
  } catch {
    worker = null;
  }
  return worker;
}

export class MidiRenderer {
  /** Zuletzt gerechneter (bzw. gerade rechnender) Stand je Clip */
  private done = new Map<string, string>();
  private busy: Job | null = null;
  private queue = new Map<string, Job>();
  private nextId = 1;
  private samples = new Map<string, SampleData>();
  private previewCtx: AudioContext | null = null;
  private lastProject: Project | null = null;

  /** Fertige Puffer: ids, die neu sind (Engine muss die Clips erst planen) bzw. ersetzt wurden */
  onReady: (added: string[], replaced: string[]) => void = () => {};

  constructor(private engine: AudioEngine) {}

  /**
   * Gleicht die MIDI-Clips mit dem Projekt ab: Puffer-id passend zur Clip-id (Kopien bekommen ihre
   * eigene), geteilte Notenlisten (Kopie, Teilen) entkoppeln, und Neues zum Rechnen einreihen.
   * Läuft bei jeder Änderung (App.changed), muss also billig bleiben, wenn sich nichts tut.
   */
  sync(p: Project): void {
    this.lastProject = p;
    const seen = new Set<object>();
    const live = new Set<string>();
    const dropped: string[] = [];
    for (const t of p.tracks) {
      for (const c of t.clips) {
        if (!c.midi) continue;
        // Kopierte Clips teilen sich sonst die Notenliste: Bearbeiten des einen änderte beide
        if (seen.has(c.midi) || c.midi.notes.some((n) => seen.has(n))) c.midi = { notes: c.midi.notes.map((n) => ({ ...n })) };
        seen.add(c.midi);
        for (const n of c.midi.notes) seen.add(n);
        const id = midiBufferId(c.id);
        if (c.bufferId !== id) c.bufferId = id;
        live.add(c.id);
        if (!t.instrument || t.hidden) continue;
        // VST3/CLAP-Instrument: spielt die native Engine aus den Noten, kein gerechneter Puffer
        if (isPluginInstrument(t.instrument)) {
          live.delete(c.id);
          if (this.engine.buffers.delete(id)) dropped.push(id);
          continue;
        }
        const sample = this.sampleFor(t.instrument);
        if (t.instrument.kind === 'sampler' && !sample) continue;
        const sr = this.engine.ctx.sampleRate;
        const key = renderKey(c, t.instrument, p.bpm, sr);
        if (this.done.get(c.id) === key && this.engine.buffers.has(id)) continue;
        if (this.busy?.clipId === c.id && this.busy.key === key) continue;
        if (this.queue.get(c.id)?.key === key) continue;
        this.queue.set(c.id, { clipId: c.id, key, notes: c.midi.notes.map((n) => ({ ...n })), inst: structuredClone(t.instrument), bpm: p.bpm, sr, sample });
      }
    }
    for (const id of [...this.done.keys()]) if (!live.has(id)) this.done.delete(id);
    for (const id of [...this.queue.keys()]) if (!live.has(id)) this.queue.delete(id);
    if (dropped.length) queueMicrotask(() => this.onReady([], dropped));
    this.pump();
  }

  /** Tempo der Session (Arpeggiator, LFO- und Delay-Sync beim Live-Spielen) */
  get bpm(): number {
    return this.lastProject?.bpm ?? 120;
  }

  /** Rechnet noch etwas? (Tests, Export wartet) */
  get pending(): boolean {
    return !!this.busy || this.queue.size > 0;
  }

  /** Wartet, bis alle eingereihten Clips gerechnet sind */
  async idle(): Promise<void> {
    while (this.pending) await new Promise((r) => setTimeout(r, 15));
  }

  private pump(): void {
    if (this.busy || !this.queue.size) return;
    const [id, job] = this.queue.entries().next().value!;
    this.queue.delete(id);
    this.busy = job;
    void this.run(job).then(
      (data) => this.finish(job, data),
      (e) => {
        console.warn('MIDI-Clip konnte nicht gerechnet werden', e);
        this.busy = null;
        this.pump();
      },
    );
  }

  private run(job: Job): Promise<Float32Array[]> {
    const w = getWorker();
    if (!w) return Promise.resolve(isKoloss(job.inst) ? renderKoloss(job.notes, job.inst.koloss, job.bpm, job.sr) : [renderNotes(job.notes, job.inst, job.bpm, job.sr, job.sample)]);
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const onMsg = (e: MessageEvent<{ id: number; data?: Float32Array[]; error?: string }>) => {
        if (e.data.id !== id) return;
        w.removeEventListener('message', onMsg);
        if (e.data.data) resolve(e.data.data);
        else reject(new Error(e.data.error ?? 'Fehler'));
      };
      w.addEventListener('message', onMsg);
      w.postMessage({ id, notes: job.notes, inst: job.inst, bpm: job.bpm, sr: job.sr, sample: job.sample });
    });
  }

  private finish(job: Job, data: Float32Array[]): void {
    this.busy = null;
    const id = midiBufferId(job.clipId);
    // Inzwischen gelöscht: nichts ablegen
    const still = this.lastProject?.tracks.some((t) => t.clips.some((c) => c.id === job.clipId));
    if (still) {
      const len = data[0]?.length ?? 0;
      const buf = new AudioBuffer({ numberOfChannels: data.length || 1, length: Math.max(1, len), sampleRate: job.sr });
      if (len) data.forEach((ch, c) => buf.copyToChannel(ch as Float32Array<ArrayBuffer>, c));
      const had = this.engine.buffers.has(id);
      this.engine.buffers.set(id, buf);
      this.done.set(job.clipId, job.key);
      if (had) this.onReady([], [id]);
      else this.onReady([id], []);
    }
    this.pump();
  }

  /** Sample des Samplers als Mono-Daten (aus der Aufnahme der Session) */
  sampleFor(inst: Instrument): SampleData | null {
    const s = inst.sampler;
    if (inst.kind !== 'sampler' || !s) return null;
    const buf = this.engine.buffers.get(s.bufferId);
    if (!buf) return null;
    const key = `${s.bufferId}|${s.offset}|${s.duration}|${buf.length}`;
    let data = this.samples.get(key);
    if (!data) {
      const a = Math.max(0, Math.floor(s.offset * buf.sampleRate));
      const b = Math.min(buf.length, a + Math.ceil(s.duration * buf.sampleRate));
      const mono = new Float32Array(Math.max(0, b - a));
      for (let c = 0; c < buf.numberOfChannels; c++) {
        const ch = buf.getChannelData(c);
        for (let i = 0; i < mono.length; i++) mono[i] += ch[a + i] / buf.numberOfChannels;
      }
      data = { data: mono, sampleRate: buf.sampleRate };
      if (this.samples.size > 8) this.samples.clear();
      this.samples.set(key, data);
    }
    return data;
  }

  /**
   * Eine Taste vorhören (Klaviatur antippen, Note setzen). Im Browser läuft der Ton durch den
   * Kanalzug der Spur (EQ, FX, Fader); in der Desktop-App spielen Plugins und KOLOSS in der
   * nativen Engine (auch durch den Kanalzug), der Rest trocken über die Web-Audio-Ausgabe.
   */
  preview(t: Track, pitch: number, vel = 100, len = 0.35): void {
    const inst = t.instrument;
    if (!inst) return;
    // VST3/CLAP und in der Desktop-App der KOLOSS: die Engine spielt die Taste kurz an
    if ((isPluginInstrument(inst) || inst.kind === 'koloss') && this.engine.liveNote(t, pitch, vel)) {
      setTimeout(() => this.engine.liveNote(t, pitch, 0), len * 1000);
      return;
    }
    if (isPluginInstrument(inst)) return;
    const sample = this.sampleFor(inst);
    if (inst.kind === 'sampler' && !sample) return;
    const out = this.engine.previewInput(t.id);
    let ctx: BaseAudioContext;
    let dest: AudioNode;
    if (out) {
      ctx = out.context;
      dest = out;
      void this.engine.resume();
    } else {
      this.previewCtx ??= new AudioContext({ latencyHint: 'interactive' });
      ctx = this.previewCtx;
      dest = ctx.destination;
      void this.previewCtx.resume();
    }
    const sr = ctx.sampleRate;
    if (isKoloss(inst)) {
      // Taste mit dem großen Synth: kurz offline rechnen (stereo, mit Effekten, höchstens 4 s)
      const ticks = Math.round((len * (this.bpm / 60)) * 960);
      const [l, r] = renderKoloss([{ p: pitch, t: 0, d: Math.max(1, ticks), v: vel }], { ...inst.koloss, arp: { ...inst.koloss.arp, on: false } }, this.bpm, sr);
      const n = Math.max(1, Math.min(l.length, 4 * sr));
      const buf = new AudioBuffer({ numberOfChannels: 2, length: n, sampleRate: sr });
      buf.copyToChannel(l.subarray(0, n) as Float32Array<ArrayBuffer>, 0);
      buf.copyToChannel(r.subarray(0, n) as Float32Array<ArrayBuffer>, 1);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(dest);
      src.start();
      src.onended = () => src.disconnect();
      return;
    }
    const voice: Voice = { start: 0, end: len, vel: vel / 127, pitch: [{ at: 0, to: pitch, glide: 0 }] };
    const frames = Math.ceil(Math.min(4, len + tailOf(inst)) * sr);
    const data = renderVoices([voice], inst, sr, frames, sample);
    const buf = new AudioBuffer({ numberOfChannels: 1, length: Math.max(1, frames), sampleRate: sr });
    buf.copyToChannel(data as Float32Array<ArrayBuffer>, 0);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(dest);
    src.start();
    src.onended = () => src.disconnect();
  }
}
