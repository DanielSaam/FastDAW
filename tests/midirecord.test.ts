import { describe, expect, it, vi } from 'vitest';
import { NoteRecorder, placeNotes, EARLY_GRACE } from '../src/midi/record';
import { MidiInput } from '../src/midi/input';
import { createVoice, renderNotes } from '../src/midi/synth';
import { createInstrument } from '../src/midi/instrument';
import { PPQ } from '../src/midi/notes';
import type { Clip } from '../src/model';

vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => false }));

// 240 BPM, 4/4: ein Takt = 1 s, eine Sekunde = 4 * PPQ Ticks
const BPM = 240;
const TPS = 4 * PPQ;

function makeClip(clips: Clip[]) {
  return (start: number, duration: number): Clip => {
    const c: Clip = { id: `c${clips.length}`, bufferId: `midi:c${clips.length}`, name: 'x', start, offset: 0, duration, midi: { notes: [] } };
    clips.push(c);
    return c;
  };
}

describe('NoteRecorder', () => {
  it('nimmt Noten auf und verwirft den Vorlauf', () => {
    const r = new NoteRecorder({ from: 2, to: Infinity, loop: null });
    r.noteOn(60, 100, 1); // Vorlauf
    r.noteOff(60, 1.5);
    r.noteOn(62, 90, 2 - EARLY_GRACE / 2); // knapp zu früh: zählt auf dem Startpunkt
    r.noteOff(62, 2.5);
    r.noteOn(64, 80, 3);
    const notes = r.finish(3.25);
    expect(notes).toEqual([
      { p: 62, t: 2, d: 0.5, v: 90 },
      { p: 64, t: 3, d: 0.25, v: 80 },
    ]);
  });

  it('Punch: nach dem Ende nichts mehr, gehaltene Noten enden am Punch-Out', () => {
    const r = new NoteRecorder({ from: 1, to: 2, loop: null });
    r.noteOn(60, 100, 1.5);
    r.noteOn(61, 100, 2.1);
    const notes = r.finish(2.4);
    expect(notes).toEqual([{ p: 60, t: 1.5, d: 0.5, v: 100 }]);
  });

  it('Loop: über das Ende gehaltene Note endet am Loop-Ende, neue im nächsten Durchlauf bleibt', () => {
    const r = new NoteRecorder({ from: 1, to: Infinity, loop: { start: 1, end: 2 } });
    r.noteOn(60, 100, 1.8);
    r.noteOn(64, 100, 1.02); // schon im neuen Durchlauf, bevor der Sprung bemerkt wurde
    r.noteOff(64, 1.05);
    r.noteOn(67, 100, 1.04);
    r.wrap(1.06);
    expect(r.held).toBe(1);
    expect(r.notes.find((n) => n.p === 60)).toMatchObject({ t: 1.8, d: expect.closeTo(0.2, 6) });
    // Loslassen nach dem Sprung (Zeit kleiner als Anschlag) zählt ebenfalls bis zum Loop-Ende
    r.noteOn(48, 100, 1.9);
    r.noteOff(48, 1.1);
    expect(r.notes.find((n) => n.p === 48)!.d).toBeCloseTo(0.1, 6);
    expect(r.pending(1.5).find((n) => n.p === 67)!.d).toBeCloseTo(0.46, 6);
  });

  it('doppeltes Note-On ohne Off beendet die alte Note', () => {
    const r = new NoteRecorder({ from: 0, to: Infinity, loop: null });
    r.noteOn(60, 100, 0.5);
    r.noteOn(60, 110, 1);
    const notes = r.finish(1.5);
    expect(notes.map((n) => [n.t, n.d, n.v])).toEqual([
      [0.5, 0.5, 100],
      [1, 0.5, 110],
    ]);
  });
});

describe('placeNotes', () => {
  it('legt einen neuen Clip auf ganze Takte an', () => {
    const clips: Clip[] = [];
    const res = placeNotes(clips, [{ p: 60, t: 1.25, d: 0.5, v: 100 }, { p: 62, t: 2.5, d: 0.25, v: 90 }], BPM, 4, makeClip(clips))!;
    expect(res.created).toBe(true);
    expect(res.clip.start).toBe(1);
    expect(res.clip.duration).toBe(2);
    expect(res.clip.midi!.notes).toEqual([
      { p: 60, t: 0.25 * TPS, d: 0.5 * TPS, v: 100 },
      { p: 62, t: 1.5 * TPS, d: 0.25 * TPS, v: 90 },
    ]);
  });

  it('Overdub in vorhandenen Clip, mit Offset, Clip wächst nach rechts', () => {
    const clips: Clip[] = [{ id: 'a', bufferId: 'midi:a', name: 'a', start: 4, offset: 0.5, duration: 1, midi: { notes: [{ p: 50, t: 0, d: 100, v: 80 }] } }];
    const res = placeNotes(clips, [{ p: 60, t: 4.25, d: 1.5, v: 100 }], BPM, 4, makeClip(clips))!;
    expect(res.created).toBe(false);
    expect(clips).toHaveLength(1);
    // Pattern beginnt bei 4 - 0.5 = 3.5 s
    expect(res.clip.midi!.notes[1]).toEqual({ p: 60, t: 0.75 * TPS, d: 1.5 * TPS, v: 100 });
    expect(res.clip.duration).toBe(2);
  });

  it('Clip wächst nach links: vorhandene Noten rücken mit', () => {
    const clips: Clip[] = [{ id: 'a', bufferId: 'midi:a', name: 'a', start: 2, offset: 0, duration: 1, midi: { notes: [{ p: 50, t: 0, d: 100, v: 80 }] } }];
    const res = placeNotes(clips, [{ p: 60, t: 1.5, d: 1, v: 100 }], BPM, 4, makeClip(clips))!;
    expect(res.clip.start).toBe(1);
    expect(res.clip.duration).toBe(2);
    expect(res.clip.offset).toBe(0);
    const old = res.clip.midi!.notes.find((n) => n.p === 50)!;
    expect(old.t).toBe(TPS);
    expect(res.clip.midi!.notes.find((n) => n.p === 60)!.t).toBe(0.5 * TPS);
  });

  it('Loop-Aufnahme: neuer Clip deckt den ganzen Loop', () => {
    const clips: Clip[] = [];
    const res = placeNotes(clips, [{ p: 60, t: 2.2, d: 0.1, v: 100 }], BPM, 4, makeClip(clips), { start: 2, end: 4 })!;
    expect([res.clip.start, res.clip.duration]).toEqual([2, 2]);
  });

  it('keine Noten: nichts', () => {
    expect(placeNotes([], [], BPM, 4, () => null as unknown as Clip)).toBeNull();
  });
});

describe('MidiInput', () => {
  function input() {
    const ev: string[] = [];
    const m = new MidiInput({ noteOn: (p, v) => ev.push(`on${p}/${v}`), noteOff: (p) => ev.push(`off${p}`) });
    const send = (...b: number[]) => m.message(new Uint8Array(b), 0);
    return { ev, m, send };
  }

  it('Note-On, Note-Off und Anschlag 0 als Off, auf allen Kanälen', () => {
    const { ev, send } = input();
    send(0x90, 60, 100);
    send(0x80, 60, 0);
    send(0x93, 62, 70);
    send(0x93, 62, 0);
    send(0x80, 64, 0); // Off ohne On: ignoriert
    expect(ev).toEqual(['on60/100', 'off60', 'on62/70', 'off62']);
  });

  it('Sustain-Pedal hält das Loslassen zurück', () => {
    const { ev, send } = input();
    send(0xb0, 64, 127);
    send(0x90, 60, 100);
    send(0x80, 60, 0);
    send(0x90, 62, 100);
    expect(ev).toEqual(['on60/100', 'on62/100']);
    send(0xb0, 64, 0);
    expect(ev).toEqual(['on60/100', 'on62/100', 'off60']);
    // 62 ist noch gedrückt
    send(0x80, 62, 0);
    expect(ev.at(-1)).toBe('off62');
  });

  it('erneuter Anschlag einer gehaltenen Taste beendet die alte Note', () => {
    const { ev, send } = input();
    send(0xb0, 64, 127);
    send(0x90, 60, 100);
    send(0x80, 60, 0);
    send(0x90, 60, 90);
    expect(ev).toEqual(['on60/100', 'off60', 'on60/90']);
  });

  it('All Notes Off', () => {
    const { ev, send } = input();
    send(0x90, 60, 100);
    send(0x90, 64, 100);
    send(0xb0, 123, 0);
    expect(ev.slice(2).sort()).toEqual(['off60', 'off64']);
  });
});

describe('Live-Stimmen', () => {
  it('klingen wie die gerechneten Clips', () => {
    const inst = createInstrument('WARM SAW');
    const sr = 48000;
    // Offline: eine Note über 0.25 s (120 BPM)
    const ref = renderNotes([{ p: 60, t: 0, d: PPQ / 2, v: 100 }], inst, 120, sr);
    const frames = ref.length;
    // Live in 128er-Blöcken, Loslassen nach 0.25 s
    const v = createVoice(inst, sr, 100 / 127, [{ at: 0, to: 60, glide: 0 }], 1, null)!;
    const out = new Float32Array(frames);
    const off = Math.round(0.25 * sr);
    for (let i = 0; i < frames; i += 128) {
      if (i <= off && off < i + 128) {
        v.render(out, i, off);
        v.release();
        v.render(out, off, Math.min(frames, i + 128));
      } else v.render(out, i, Math.min(frames, i + 128));
    }
    let diff = 0;
    let peak = 0;
    for (let i = 0; i < frames; i++) {
      diff = Math.max(diff, Math.abs(out[i] - ref[i]));
      peak = Math.max(peak, Math.abs(ref[i]));
    }
    expect(peak).toBeGreaterThan(0.05);
    expect(diff).toBeLessThan(1e-4);
  });
});

describe('timelineNotes (Instrument-Plugins)', () => {
  it('Clip-Fenster, Kappen am Clip-Ende, stumme Noten weg', async () => {
    const { timelineNotes } = await import('../src/midi/notes');
    // 120 BPM: eine Viertel = 0,5 s; Pattern beginnt bei 2 - 0,5 = 1,5 s
    const clip = {
      start: 2,
      offset: 0.5,
      duration: 1,
      midi: {
        notes: [
          { p: 60, t: 0, d: PPQ, v: 100 }, // vor dem Fenster angeschlagen: weg
          { p: 62, t: PPQ, d: PPQ / 2, v: 90 }, // bei 2,0 s
          { p: 64, t: PPQ * 2, d: PPQ * 4, v: 80 }, // bei 2,5 s, gekappt auf 3,0 s
          { p: 65, t: PPQ * 2, d: PPQ, v: 80, m: 1 as const }, // stumm
          { p: 67, t: PPQ * 3, d: PPQ, v: 70 }, // bei 3,0 s = Clip-Ende: weg
        ],
      },
    };
    expect(timelineNotes([clip], 120)).toEqual([
      { t: 2, d: 0.25, p: 62, v: 90 },
      { t: 2.5, d: 0.5, p: 64, v: 80 },
    ]);
  });
});
