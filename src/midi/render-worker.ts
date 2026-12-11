// Web Worker: rechnet die Noten eines MIDI-Clips zu Audio, abseits der Oberfläche.
// Antwort: data = Kanäle (1 = mono, 2 = stereo).
import { type Instrument, isKoloss } from './instrument';
import { renderKoloss } from './koloss/engine';
import type { Note } from './notes';
import { type SampleData, renderNotes } from './synth';

interface Job {
  id: number;
  notes: Note[];
  inst: Instrument;
  bpm: number;
  sr: number;
  sample: SampleData | null;
}

self.onmessage = (e: MessageEvent<Job>) => {
  const { id, notes, inst, bpm, sr, sample } = e.data;
  try {
    // KOLOSS rechnet stereo, die kleinen Instrumente mono
    const out = isKoloss(inst) ? renderKoloss(notes, inst.koloss, bpm, sr) : [renderNotes(notes, inst, bpm, sr, sample)];
    (self as unknown as Worker).postMessage({ id, data: out }, out.map((c) => c.buffer));
  } catch (err) {
    (self as unknown as Worker).postMessage({ id, error: String(err) });
  }
};
