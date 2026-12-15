import { describe, expect, it } from 'vitest';
import { loopInfo, syncStart } from '../src/browser/syncpreview';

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
