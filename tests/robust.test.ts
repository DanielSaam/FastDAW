import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import * as db from '../src/storage/db';
import { TakeSaver } from '../src/recovery';
import { Ticker } from '../src/audio/ticker';

const info = (over: Partial<db.TakeInfo> = {}): db.TakeInfo => ({
  sessionId: 's1',
  trackId: 't1',
  trackName: 'Vox',
  start: null,
  recordFrom: 4,
  recordTo: null,
  sampleRate: 48000,
  channels: 2,
  startedAt: 1,
  ...over,
});

const block = (v: number, n = 4) => [new Float32Array(n).fill(v), new Float32Array(n).fill(-v)];

describe('Sicherung der laufenden Aufnahme', () => {
  let saver: TakeSaver | null = null;
  beforeEach(async () => {
    // Takt der vorigen Sicherung beenden
    await saver?.finish();
    saver = null;
    db.resetConnection();
    globalThis.indexedDB = new IDBFactory();
  });

  it('ohne Sicherung: nichts wiederherzustellen', async () => {
    expect(await db.takeLoad()).toBeNull();
  });

  it('setzt die Blöcke in Reihenfolge wieder zusammen, mit nachgetragener Startposition', async () => {
    const s = (saver = new TakeSaver());
    s.begin(info());
    expect(s.waitingForStart).toBe(true);
    s.setStart(3.25);
    expect(s.waitingForStart).toBe(false);
    s.push(block(0.1));
    s.push(block(0.2));
    s.flush();
    s.push(block(0.3, 2));
    s.flush();
    // Schreibvorgänge abwarten (Absturz hier: alles bis zum letzten flush ist sicher)
    await s['queue'];
    const take = await db.takeLoad();
    expect(take?.info.start).toBe(3.25);
    expect(take?.info.trackName).toBe('Vox');
    expect(Array.from(take!.channels[0])).toEqual([0.1, 0.1, 0.1, 0.1, 0.2, 0.2, 0.2, 0.2, 0.3, 0.3].map(Math.fround));
    expect(take!.channels[1][9]).toBeCloseTo(-0.3, 6);
  });

  it('Mono-Blöcke bei Mono-Aufnahme', async () => {
    const s = (saver = new TakeSaver());
    s.begin(info({ channels: 1 }));
    s.push([new Float32Array([1, 2])]);
    s.flush();
    await s['queue'];
    const take = await db.takeLoad();
    expect(take!.channels.length).toBe(1);
    expect(Array.from(take!.channels[0])).toEqual([1, 2]);
  });

  it('nach regulärem Ende ist die Sicherung weg, auch wenn noch geschrieben wurde', async () => {
    const s = (saver = new TakeSaver());
    s.begin(info());
    s.push(block(0.5));
    s.flush();
    await s.finish();
    expect(await db.takeLoad()).toBeNull();
  });

  it('ein neuer Take ersetzt eine alte Sicherung', async () => {
    const s = (saver = new TakeSaver());
    s.begin(info({ trackName: 'Alt' }));
    s.push(block(0.5));
    s.flush();
    s.begin(info({ trackName: 'Neu' }));
    s.push(block(0.25, 1));
    s.flush();
    await s['queue'];
    const take = await db.takeLoad();
    expect(take!.info.trackName).toBe('Neu');
    expect(take!.channels[0].length).toBe(1);
  });
});

describe('Scheduler-Takt', () => {
  it('ohne Worker (Tests) läuft er per setInterval und lässt sich stoppen', () => {
    vi.useFakeTimers();
    try {
      const t = new Ticker();
      let n = 0;
      t.start(25, () => n++);
      vi.advanceTimersByTime(100);
      expect(n).toBe(4);
      t.stop();
      vi.advanceTimersByTime(100);
      expect(n).toBe(4);
      expect(t.running).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
