// Web Worker: rechnet die Noten eines MIDI-Clips zu Audio, abseits der Oberfläche.
import type { Instrument } from './instrument';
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
    const out = renderNotes(notes, inst, bpm, sr, sample);
    (self as unknown as Worker).postMessage({ id, data: out }, [out.buffer]);
  } catch (err) {
    (self as unknown as Worker).postMessage({ id, error: String(err) });
  }
};
