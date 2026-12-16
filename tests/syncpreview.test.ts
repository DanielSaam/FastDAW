import { describe, expect, it } from 'vitest';
import { type NativeOut, SyncPreview, loopInfo, nativeOut, syncStart } from '../src/browser/syncpreview';

describe('Vorhören im Takt', () => {
  it('setzt auf dem nächsten Schlag ein, mit Mindestvorlauf', () => {
    // 120 BPM: Schläge alle 0,5 s
    expect(syncStart(1.2, 120, null, 0.05)).toEqual({ wait: expect.closeTo(0.3, 6), offset: 0 });
    // Zu knapp vor dem Schlag: erst der übernächste
    const s = syncStart(1.48, 120, null, 0.05);
    expect(s.wait).toBeCloseTo(0.52, 6);
    // Genau auf dem Schlag mit Vorlauf 0: sofort
    expect(syncStart(2, 120, null, 0).wait).toBeCloseTo(0, 6);
  });

  it('Loop startet phasenrichtig, als liefe er seit Takt 1', () => {
    // 2-Takt-Loop bei 120 BPM = 4 s; Einsatz bei 9,5 s → Stelle 1,5 s im Loop
    const s = syncStart(9.3, 120, 4, 0.05);
    expect(s.wait).toBeCloseTo(0.2, 6);
    expect(s.offset).toBeCloseTo(1.5, 6);
  });

  it('erkennt Loops am Namen oder an „loop“ plus Länge, sonst One-Shot', () => {
    expect(loopInfo('Drum Loop 120 BPM.wav', 4, 4, 100)).toEqual({ bpm: 120, beats: 8, mode: 'beats' });
    expect(loopInfo('Pad Amoll 90bpm.wav', 10.67, 4, 120)).toMatchObject({ bpm: 90, beats: 16, mode: 'tones' });
    // Ohne Tempo im Namen, aber "Loop": 2 Takte in 4 s = 120 BPM
    expect(loopInfo('Funky Loop.wav', 4, 4, 118)).toMatchObject({ bpm: 120, beats: 8 });
    expect(loopInfo('Kick 01.wav', 0.6, 4, 120)).toBeNull();
    expect(loopInfo('Ah Chor.wav', 2.5, 4, 120)).toBeNull();
    // Tempo im Namen, aber kürzer als ein Schlag (Hit aus einem Kit "… 120")
    expect(loopInfo('Snare 120 BPM.wav', 0.2, 4, 120)).toBeNull();
  });
});

describe('Vorhören über die native Engine (Desktop)', () => {
  const buf = (duration: number) => ({ duration }) as AudioBuffer;
  function setup(playing = false) {
    const calls: string[] = [];
    const out: NativeOut = {
      play: (b, gain, loopLen, sync, from, bpm) => calls.push(`play ${b.duration} ${gain} ${loopLen} ${sync} ${from} ${bpm}`),
      stop: () => calls.push('stop'),
      gain: (v) => calls.push(`gain ${v}`),
    };
    const clock = { playing, position: () => 1.2, bpm: 120 };
    const p = new SyncPreview(() => {
      throw new Error('kein AudioContext auf dem Desktop');
    }, clock, out);
    return { p, calls, clock };
  }

  it('spielt frei ab der angetippten Stelle, ohne AudioContext', () => {
    const { p, calls } = setup();
    p.play(buf(2), null, 0.5, false);
    expect(calls).toEqual(['play 2 0.8 0 false 0.5 120']);
    expect(p.active).toBe(true);
    p.volume = 0.5;
    p.stop();
    expect(calls.slice(1)).toEqual(['gain 0.5', 'stop']);
    expect(p.active).toBe(false);
  });

  it('Loop bei laufendem Playback: Engine setzt im Takt ein, Transport-Stopp beendet', () => {
    const { p, calls, clock } = setup(true);
    p.play(buf(4), 2, 0);
    expect(calls).toEqual(['play 4 0.8 2 true 0 120']);
    expect(p.tick()).toBe(true);
    clock.playing = false;
    expect(p.tick()).toBe(false);
    expect(calls.at(-1)).toBe('stop');
  });

  it('Loop startet neu im Takt, wenn das Playback losläuft', () => {
    const { p, calls, clock } = setup(false);
    p.play(buf(4), 2, 0);
    expect(calls).toEqual(['play 4 0.8 2 false 0 120']);
    clock.playing = true;
    p.tick();
    expect(calls).toEqual(['play 4 0.8 2 false 0 120', 'play 4 0.8 2 true 0 120']);
  });

  it('lädt jeden Klang nur einmal und hält die Reihenfolge ein', async () => {
    const log: string[] = [];
    const wait = () => new Promise<void>((r) => setTimeout(r, 5));
    const out = nativeOut(
      {
        previewLoad: async (b) => {
          await wait();
          log.push(`load ${b.duration}`);
        },
        previewPlay: async (_g, loopLen) => {
          log.push(`play ${loopLen}`);
        },
        previewStop: async () => {
          log.push('stop');
        },
        previewGain: async (g) => {
          log.push(`gain ${g}`);
        },
      },
      (e) => log.push(`error ${e.message}`),
    );
    const b = buf(1);
    out.play(b, 1, 0, false, 0, 120);
    out.play(b, 1, 2, false, 0, 120);
    out.stop();
    await new Promise((r) => setTimeout(r, 30));
    expect(log).toEqual(['load 1', 'play 0', 'play 2', 'stop']);
  });
});
