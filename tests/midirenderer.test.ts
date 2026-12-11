// MidiRenderer: mehrere Clips rechnen parallel, ein veralteter Auftrag wird abgebrochen (Worker
// beendet) statt zu Ende gerechnet, und nur der neueste Stand landet in der Engine.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AudioEngine } from '../src/audio/engine';
import { createInstrument } from '../src/midi/instrument';
import { MidiRenderer } from '../src/midi/renderer';
import type { Project, Track } from '../src/model';

/** Worker-Attrappe: Aufträge bleiben liegen, bis der Test sie beantwortet */
class FakeWorker {
  static all: FakeWorker[] = [];
  jobs: { id: number; notes: unknown[] }[] = [];
  terminated = false;
  private listeners: ((e: MessageEvent) => void)[] = [];
  constructor() {
    FakeWorker.all.push(this);
  }
  addEventListener(_t: string, f: (e: MessageEvent) => void) {
    this.listeners.push(f);
  }
  removeEventListener(_t: string, f: (e: MessageEvent) => void) {
    this.listeners = this.listeners.filter((x) => x !== f);
  }
  postMessage(m: { id: number; notes: unknown[] }) {
    this.jobs.push(m);
  }
  terminate() {
    this.terminated = true;
  }
  answer(len: number) {
    const j = this.jobs.shift()!;
    for (const f of [...this.listeners]) f({ data: { id: j.id, data: [new Float32Array(len)] } } as MessageEvent);
  }
}

class FakeBuffer {
  numberOfChannels: number;
  length: number;
  constructor(o: { numberOfChannels: number; length: number }) {
    this.numberOfChannels = o.numberOfChannels;
    this.length = o.length;
  }
  copyToChannel() {}
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('MidiRenderer', () => {
  beforeEach(() => {
    FakeWorker.all = [];
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('AudioBuffer', FakeBuffer);
    vi.stubGlobal('navigator', { hardwareConcurrency: 4 });
  });
  afterEach(() => vi.unstubAllGlobals());

  const setup = (clips: number) => {
    const engine = { buffers: new Map<string, FakeBuffer>(), ctx: { sampleRate: 48000 } } as unknown as AudioEngine;
    const track = { id: 't', instrument: createInstrument(), clips: [] } as unknown as Track;
    for (let i = 0; i < clips; i++) track.clips.push({ id: `c${i}`, bufferId: '', name: '', start: i * 2, offset: 0, duration: 2, midi: { notes: [{ p: 60, t: 0, d: 960, v: 100 }] } });
    const project = { bpm: 120, tracks: [track] } as unknown as Project;
    const r = new MidiRenderer(engine);
    const ready: string[] = [];
    r.onReady = (a, b) => ready.push(...a, ...b);
    return { engine, track, project, r, ready };
  };

  it('rechnet bis zu 3 Clips gleichzeitig', () => {
    const { project, r } = setup(5);
    r.sync(project);
    expect(FakeWorker.all).toHaveLength(3);
    expect(FakeWorker.all.every((w) => w.jobs.length === 1)).toBe(true);
  });

  it('bricht einen veralteten Auftrag ab und rechnet nur den neuen Stand fertig', async () => {
    const { engine, track, project, r, ready } = setup(1);
    r.sync(project);
    const first = FakeWorker.all[0];
    // Note verschoben, während noch gerechnet wird
    track.clips[0].midi!.notes[0].p = 62;
    r.sync(project);
    expect(first.terminated).toBe(true);
    expect(FakeWorker.all).toHaveLength(2);
    const second = FakeWorker.all[1];
    expect((second.jobs[0].notes[0] as { p: number }).p).toBe(62);
    second.answer(100);
    await flush();
    expect(ready).toEqual(['midi:c0']);
    expect((engine.buffers.get('midi:c0') as unknown as FakeBuffer).length).toBe(100);
    expect(r.pending).toBe(false);
    // Unverändert: kein neuer Auftrag
    r.sync(project);
    expect(second.jobs).toHaveLength(0);
  });

  it('gelöschter Clip: laufender Auftrag wird verworfen', () => {
    const { track, project, r } = setup(1);
    r.sync(project);
    track.clips.length = 0;
    r.sync(project);
    expect(FakeWorker.all[0].terminated).toBe(true);
    expect(r.pending).toBe(false);
  });
});

describe('renderKey', () => {
  it('ändert sich mit jeder Note, Länge, Stärke, Slide und Stumm, nicht mit Kopien', async () => {
    const { renderKey } = await import('../src/midi/renderer');
    const base = [
      { p: 60, t: 0, d: 240, v: 100 },
      { p: 64, t: 240, d: 240, v: 90 },
    ];
    const k = renderKey(base, 'i');
    expect(renderKey(base.map((n) => ({ ...n })), 'i')).toBe(k);
    const variants = [
      (n: (typeof base)[0]) => (n.p = 61),
      (n: (typeof base)[0]) => (n.t = 1),
      (n: (typeof base)[0]) => (n.d = 239.5),
      (n: (typeof base)[0]) => (n.v = 99),
      (n: (typeof base)[0] & { s?: 1 }) => (n.s = 1),
      (n: (typeof base)[0] & { m?: 1 }) => (n.m = 1),
    ];
    for (const f of variants) {
      const c = base.map((n) => ({ ...n }));
      f(c[1]);
      expect(renderKey(c, 'i')).not.toBe(k);
    }
    expect(renderKey(base.slice(0, 1), 'i')).not.toBe(k);
    expect(renderKey(base, 'j')).not.toBe(k);
  });
});
