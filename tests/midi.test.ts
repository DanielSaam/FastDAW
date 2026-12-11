import { describe, expect, it } from 'vitest';
import { PPQ, type Note, arpeggiate, chop, flip, humanize, inScale, legato, normalizeMidi, notesEnd, quantize, reverse, snapTicks, snapToScale, strum, noteName, notesSig } from '../src/midi/notes';
import { buildVoices, pitchAt, renderNotes } from '../src/midi/synth';
import { createInstrument, normalizeInstrument, synthPreset } from '../src/midi/instrument';
import { createProject, createTrack, normalizeProject, trackBufferIds, midiBufferId, clipBuffers } from '../src/model';

const n = (p: number, t: number, d: number, v = 100, extra: Partial<Note> = {}): Note => ({ p, t, d, v, ...extra });
const q = PPQ;

describe('Noten-Werkzeuge', () => {
  it('Notennamen mit H und C3 = 60', () => {
    expect(noteName(60)).toBe('C3');
    expect(noteName(71)).toBe('H3');
    expect(noteName(61)).toBe('C#3');
  });

  it('Rasterwerte in Ticks', () => {
    expect(snapTicks('1/16')).toBe(q / 4);
    expect(snapTicks('1/8T')).toBe(q / 3);
    expect(snapTicks('1/1')).toBe(q * 4);
  });

  it('Quantisieren voll, halb und mit Länge', () => {
    const a = [n(60, 130, 200)];
    quantize(a, q / 4);
    expect(a[0].t).toBe(240);
    expect(a[0].d).toBe(200);
    const b = [n(60, 100, 200)];
    quantize(b, q / 4, { strength: 0.5 });
    expect(b[0].t).toBe(50);
    const c = [n(60, 250, 300)];
    quantize(c, q / 4, { ends: true });
    expect(c[0].t).toBe(240);
    expect(c[0].t + c[0].d).toBe(480);
  });

  it('Swing schiebt jede zweite Rasterposition', () => {
    const a = [n(60, 0, 100), n(60, 240, 100)];
    quantize(a, 240, { swing: 0.5 });
    expect(a[0].t).toBe(0);
    expect(a[1].t).toBe(300);
  });

  it('Legato verlängert bis zur nächsten Note, Akkorde gemeinsam', () => {
    const a = [n(60, 0, 100), n(64, 0, 50), n(62, 480, 100)];
    legato(a);
    expect(a[0].d).toBe(480);
    expect(a[1].d).toBe(480);
    expect(a[2].d).toBe(100);
  });

  it('Strum versetzt die Akkordtöne, das Ende bleibt', () => {
    const a = [n(64, 0, 960), n(60, 0, 960), n(67, 0, 960)];
    strum(a, 40);
    const byP = Object.fromEntries(a.map((x) => [x.p, x]));
    expect(byP[60].t).toBe(0);
    expect(byP[64].t).toBe(40);
    expect(byP[67].t).toBe(80);
    expect(byP[67].t + byP[67].d).toBe(960);
    const up = [n(60, 0, 960), n(67, 0, 960)];
    strum(up, 40, true);
    expect(up.find((x) => x.p === 67)!.t).toBe(0);
  });

  it('Arpeggio zerlegt einen Akkord im Raster', () => {
    const out = arpeggiate([n(60, 0, 960), n(64, 0, 960), n(67, 0, 960)], 240, 'up', 1);
    expect(out.map((x) => [x.p, x.t])).toEqual([
      [60, 0],
      [64, 240],
      [67, 480],
      [60, 720],
    ]);
    const ud = arpeggiate([n(60, 0, 1440), n(64, 0, 1440), n(67, 0, 1440)], 240, 'updown');
    expect(ud.map((x) => x.p)).toEqual([60, 64, 67, 64, 60, 64]);
  });

  it('Zerhacken, Umkehren, Spiegeln', () => {
    expect(chop([n(60, 0, 960)], 240).map((x) => x.t)).toEqual([0, 240, 480, 720]);
    const r = [n(60, 0, 240), n(62, 480, 480)];
    reverse(r);
    expect(r.map((x) => x.t)).toEqual([720, 0]);
    expect(notesEnd(r)).toBe(960);
    const f = [n(60, 0, 1), n(67, 0, 1), n(64, 0, 1)];
    flip(f);
    expect(f.map((x) => x.p)).toEqual([67, 60, 63]);
  });

  it('Humanisieren bleibt in Grenzen', () => {
    const a = Array.from({ length: 50 }, (_, i) => n(60, 1000 + i, 200, 100));
    let k = 0;
    humanize(a, 20, 10, () => (k++ % 10) / 10);
    for (const x of a) {
      expect(Math.abs(x.v - 100)).toBeLessThanOrEqual(10);
      expect(x.d).toBeGreaterThan(0);
    }
  });

  it('Tonleiter: Zugehörigkeit und Einrasten', () => {
    expect(inScale(61, 0, 'dur')).toBe(false);
    expect(inScale(69, 9, 'moll')).toBe(true);
    expect(snapToScale(61, 0, 'dur')).toBe(60);
    expect(snapToScale(66, 0, 'dur')).toBe(65);
  });

  it('normalizeMidi räumt kaputte Daten auf und sortiert', () => {
    const m = normalizeMidi({ notes: [{ p: 200, t: 5.4, d: 0, v: 300 }, null, { p: 60, t: 0, d: 10 }, { p: 'x', t: 0, d: 1 }] });
    expect(m!.notes).toEqual([
      { p: 60, t: 0, d: 10, v: 100 },
      { p: 127, t: 5, d: 1, v: 127 },
    ]);
    expect(normalizeMidi('nope')).toBeUndefined();
  });

  it('Fingerabdruck ändert sich mit jeder Note', () => {
    const a = [n(60, 0, 10)];
    const s = notesSig(a);
    a[0].v = 99;
    expect(notesSig(a)).not.toBe(s);
  });
});

describe('Synth', () => {
  it('Poly: jede Note eine Stimme, Mono: Legato gleitet', () => {
    const notes = [n(60, 0, q), n(64, q / 2, q)];
    expect(buildVoices(notes, 120, false, 0.05)).toHaveLength(2);
    const mono = buildVoices(notes, 120, true, 0.05);
    expect(mono).toHaveLength(1);
    expect(mono[0].pitch.map((e) => e.to)).toEqual([60, 64]);
    expect(mono[0].end).toBeCloseTo(0.75, 6);
  });

  it('Slide-Noten schlagen nicht an, sondern ziehen die klingende Note', () => {
    const v = buildVoices([n(60, 0, q * 2), n(67, q, q / 2, 100, { s: 1 })], 120, false, 0);
    expect(v).toHaveLength(1);
    expect(pitchAt(v[0].pitch, 0.4)).toBe(60);
    expect(pitchAt(v[0].pitch, 0.5 + 0.125)).toBeCloseTo(63.5, 5);
    expect(pitchAt(v[0].pitch, 0.9)).toBe(67);
  });

  it('Stumme Noten klingen nicht', () => {
    expect(buildVoices([n(60, 0, q, 100, { m: 1 })], 120, false, 0)).toHaveLength(0);
  });

  it('rendert hörbar, ohne Übersteuern, und mit Ausklang', () => {
    const inst = createInstrument('WARM SAW');
    const sr = 48000;
    const out = renderNotes([n(48, 0, q), n(52, 0, q), n(55, 0, q)], inst, 120, sr);
    expect(out.length).toBeGreaterThan(0.5 * sr);
    let peak = 0;
    for (const x of out) peak = Math.max(peak, Math.abs(x));
    expect(peak).toBeGreaterThan(0.05);
    expect(peak).toBeLessThan(1);
    expect(out.every(Number.isFinite)).toBe(true);
    // Nach dem Ausklang still
    expect(Math.abs(out[out.length - 1])).toBeLessThan(1e-3);
  });

  it('Tonhöhe stimmt (Nulldurchgänge eines Sinus)', () => {
    const inst = createInstrument();
    inst.synth = { ...synthPreset('WARM SAW'), wave1: 'sine', wave2: 'sine', mix: 0, cutoff: 18000, envAmt: 0, sustain: 1, attack: 0.001 };
    const sr = 48000;
    const out = renderNotes([n(69, 0, q * 2)], inst, 120, sr);
    let zc = 0;
    for (let i = sr * 0.1; i < sr * 0.6; i++) if (out[i - 1] <= 0 && out[i] > 0) zc++;
    expect(zc).toBeGreaterThanOrEqual(219);
    expect(zc).toBeLessThanOrEqual(221);
  });

  it('Sampler spielt das Sample transponiert', () => {
    const sr = 48000;
    const data = new Float32Array(sr).map((_, i) => Math.sin((2 * Math.PI * 220 * i) / sr));
    const inst = normalizeInstrument({ kind: 'sampler', synth: {}, sampler: { bufferId: 'a', offset: 0, duration: 1, root: 57, oneShot: false } })!;
    const out = renderNotes([n(69, 0, q)], inst, 120, sr, { data, sampleRate: sr });
    let zc = 0;
    for (let i = sr * 0.05; i < sr * 0.45; i++) if (out[i - 1] <= 0 && out[i] > 0) zc++;
    // eine Oktave höher: 440 Hz
    expect(zc).toBeGreaterThanOrEqual(175);
    expect(zc).toBeLessThanOrEqual(177);
  });
});

describe('Modell', () => {
  it('Instrument-Spur und MIDI-Clip überstehen Speichern und Laden', () => {
    const p = createProject();
    const t = createTrack(0);
    t.instrument = createInstrument('PLUCK');
    t.armed = true;
    t.clips.push({ id: 'c1', bufferId: 'x', name: 'P', start: 0, offset: 0, duration: 2, midi: { notes: [n(60, 0, 100)] }, warp: { src: 'y', bpm: 100, mode: 'beats', at: 120 } });
    p.tracks = [t];
    const back = normalizeProject(JSON.parse(JSON.stringify(p)));
    const bt = back.tracks[0];
    expect(bt.instrument?.preset).toBe('PLUCK');
    // Instrument-Spuren dürfen jetzt scharf bleiben (Notenaufnahme)
    expect(bt.armed).toBe(true);
    expect(bt.clips[0].bufferId).toBe(midiBufferId('c1'));
    expect(bt.clips[0].warp).toBeUndefined();
    // Gerechnete Noten sind keine Aufnahme: weder laden noch sichern
    expect(clipBuffers(bt.clips[0])).toEqual([]);
    expect(trackBufferIds(bt)).toEqual([]);
  });

  it('Sampler-Aufnahme gehört zu den Aufnahmen der Spur', () => {
    const t = createTrack(0);
    t.instrument = normalizeInstrument({ kind: 'sampler', sampler: { bufferId: 'rec1', offset: 0, duration: 1 } });
    expect(trackBufferIds(t)).toEqual(['rec1']);
  });

  it('Ungültige Instrumentwerte werden begrenzt', () => {
    const i = normalizeInstrument({ kind: 'sampler', synth: { cutoff: 1e9, wave1: 'foo', semi2: 3.6 } })!;
    expect(i.kind).toBe('synth');
    expect(i.synth.cutoff).toBe(18000);
    expect(i.synth.wave1).toBe('saw');
    expect(i.synth.semi2).toBe(4);
  });
});
