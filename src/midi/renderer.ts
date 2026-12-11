// Macht aus den MIDI-Clips der Instrument-Spuren hörbares Audio. Jeder MIDI-Clip bekommt einen
// Puffer unter midiBufferId(clip.id) in engine.buffers; ab da spielen ihn Web-Audio-Engine, native
// Engine, WAV-Export und Bounce wie jeden Audio-Clip. Ändern sich Noten, Instrument oder Tempo,
// wird im Web Worker neu gerechnet, und die Engine tauscht den Puffer während der Wiedergabe aus.
//
// Die gerechneten Puffer landen nie in IndexedDB: Sie entstehen beim Laden einer Session neu.

import type { AudioEngine } from '../audio/engine';
import { type Project, type Track, midiBufferId } from '../model';
import { type Instrument, isKoloss, isPluginInstrument } from './instrument';
import { renderKoloss } from './koloss/engine';
import type { Note } from './notes';
import { type SampleData, renderNotes } from './synth';

interface Job {
  clipId: string;
  key: string;
  notes: Note[];
  inst: Instrument;
  bpm: number;
  sr: number;
  sample: SampleData | null;
}

/** Was am Instrument das Klangergebnis bestimmt (einmal je Spur und Abgleich) */
function instKey(inst: Instrument, bpm: number, sr: number): string {
  const i = isKoloss(inst) ? { k: 'k', s: inst.koloss } : inst.kind === 'sampler' && inst.sampler ? { k: 's', s: inst.sampler, g: inst.synth.glide, m: inst.synth.mono } : { k: 'y', s: inst.synth };
  return hash(JSON.stringify([i, bpm, sr]));
}

const f64 = new Float64Array(1);
const u32 = new Uint32Array(f64.buffer);

/**
 * Was das Klangergebnis eines Clips bestimmt (ohne Lage auf der Timeline): Noten als Zahlen
 * gehasht (kein JSON: läuft bei jeder Änderung für jeden MIDI-Clip) plus Instrument.
 */
export function renderKey(notes: readonly Note[], inst: string): string {
  let a = 0x811c9dc5 ^ notes.length, b = 0x5bd1e995;
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    // Ganze Ticks sind die Regel; Bruchteile gehen über ihre Bits ein
    const t = n.t, d = n.d;
    const w0 = n.p | ((n.v + (n.s ? 128 : 0) + (n.m ? 256 : 0)) << 8);
    const w1 = t === (t | 0) ? t : bits(t);
    const w2 = d === (d | 0) ? d : bits(d);
    a = Math.imul(a ^ w0, 0x01000193);
    b = Math.imul(b ^ w0, 0x5bd1e995);
    a = Math.imul(a ^ w1, 0x01000193);
    b = Math.imul(b ^ w1, 0x5bd1e995);
    a = Math.imul(a ^ w2, 0x01000193);
    b = Math.imul(b ^ w2, 0x5bd1e995);
    a ^= a >>> 15;
    b ^= b >>> 13;
  }
  return (a >>> 0).toString(36) + (b >>> 0).toString(36) + inst;
}

function bits(x: number): number {
  f64[0] = x;
  return u32[0] ^ Math.imul(u32[1], 0x9e3779b1);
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

/** Ein Rechen-Worker mit seinem laufenden Auftrag */
interface Lane {
  worker: Worker | null;
  job: Job | null;
  /** Auftrag abbrechen (Worker wird beendet): Promise von run() wird verworfen */
  cancel: (() => void) | null;
}

/**
 * So viele Clips rechnen gleichzeitig (eigene Worker). Ein Kern bleibt für Oberfläche und Audio;
 * mehr als 3 bringt beim Laden kaum noch etwas und kostet Speicher.
 */
function poolSize(): number {
  const cores = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 2 : 2;
  return Math.max(1, Math.min(3, cores - 1));
}

function spawn(): Worker | null {
  try {
    return typeof Worker === 'undefined' ? null : new Worker(new URL('./render-worker.ts', import.meta.url), { type: 'module' });
  } catch {
    return null;
  }
}

export class MidiRenderer {
  /** Zuletzt gerechneter (bzw. gerade rechnender) Stand je Clip */
  private done = new Map<string, string>();
  /** Rechen-Worker (erst bei Bedarf angelegt) */
  private lanes: Lane[] = [];
  private queue = new Map<string, Job>();
  private nextId = 1;
  private samples = new Map<string, SampleData>();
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
    let ik: string | null = null;
    let ikTrack: Track | null = null;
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
        if (ik === null || ikTrack !== t) {
          ik = instKey(t.instrument, p.bpm, sr);
          ikTrack = t;
        }
        const key = renderKey(c.midi.notes, ik);
        if (this.done.get(c.id) === key && this.engine.buffers.has(id)) continue;
        const running = this.lanes.find((l) => l.job?.clipId === c.id);
        if (running?.job!.key === key) continue;
        // Rechnet gerade einen veralteten Stand (Regler gezogen, Note verschoben): abbrechen,
        // sonst kommt der neue Stand erst nach der ganzen alten Rechnung dran
        if (running) this.abort(running);
        if (this.queue.get(c.id)?.key === key) continue;
        this.queue.set(c.id, { clipId: c.id, key, notes: c.midi.notes.map((n) => ({ ...n })), inst: structuredClone(t.instrument), bpm: p.bpm, sr, sample });
      }
    }
    for (const id of [...this.done.keys()]) if (!live.has(id)) this.done.delete(id);
    for (const id of [...this.queue.keys()]) if (!live.has(id)) this.queue.delete(id);
    for (const l of this.lanes) if (l.job && !live.has(l.job.clipId)) this.abort(l);
    if (dropped.length) queueMicrotask(() => this.onReady([], dropped));
    this.pump();
  }

  /** Tempo der Session (Arpeggiator, LFO- und Delay-Sync beim Live-Spielen) */
  get bpm(): number {
    return this.lastProject?.bpm ?? 120;
  }

  /** Rechnet noch etwas? (Tests, Export wartet) */
  get pending(): boolean {
    return this.queue.size > 0 || this.lanes.some((l) => l.job);
  }

  /** Wartet, bis alle eingereihten Clips gerechnet sind */
  async idle(): Promise<void> {
    while (this.pending) await new Promise((r) => setTimeout(r, 15));
  }

  private pump(): void {
    while (this.queue.size) {
      let lane = this.lanes.find((l) => !l.job);
      if (!lane && this.lanes.length < poolSize()) {
        lane = { worker: null, job: null, cancel: null };
        this.lanes.push(lane);
      }
      if (!lane) return;
      const [id, job] = this.queue.entries().next().value!;
      this.queue.delete(id);
      this.start(lane, job);
    }
  }

  private start(lane: Lane, job: Job): void {
    lane.job = job;
    let dropped = false;
    lane.cancel = () => {
      dropped = true;
    };
    void this.run(lane, job).then(
      (data) => {
        if (dropped) return;
        lane.job = lane.cancel = null;
        this.finish(job, data);
      },
      (e) => {
        if (dropped) return;
        console.warn('MIDI-Clip konnte nicht gerechnet werden', e);
        lane.job = lane.cancel = null;
        this.pump();
      },
    );
  }

  /** Laufenden Auftrag verwerfen: Worker beenden (rechnet sonst bis zum Ende weiter) */
  private abort(lane: Lane): void {
    lane.cancel?.();
    lane.cancel = null;
    lane.job = null;
    lane.worker?.terminate();
    lane.worker = null;
  }

  private run(lane: Lane, job: Job): Promise<Float32Array[]> {
    lane.worker ??= spawn();
    const w = lane.worker;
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
}
