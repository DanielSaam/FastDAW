// Abbau des Audio-Graphen: Was von selbst weiterläuft (LFO-Oszillatoren, Worklet-Prozessoren),
// muss beim Entfernen eines Moduls gestoppt werden, sonst rechnet es ewig im Hintergrund weiter.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FxRack } from '../src/audio/fxrack';
import { markDspReady } from '../src/audio/dspstate';
import { FX_REGISTRY, createUnit } from '../src/fx/registry';

/** Minimaler Ersatz für einen AudioContext: Knoten, Parameter und gestartete Quellen mitzählen. */
function fakeContext() {
  const started = new Set<object>();
  const param = () => ({
    value: 0,
    setTargetAtTime() {},
    setValueAtTime() {},
    linearRampToValueAtTime() {},
    cancelScheduledValues() {},
  });
  const node = (extra: Record<string, unknown> = {}) => {
    const n: Record<string, unknown> = {
      gain: param(),
      frequency: param(),
      Q: param(),
      delayTime: param(),
      offset: param(),
      connect: (to: unknown) => to,
      disconnect() {},
      ...extra,
    };
    return n;
  };
  const ctx = {
    sampleRate: 48000,
    currentTime: 0,
    createGain: () => node(),
    createBiquadFilter: () => node({ type: 'peaking' }),
    createDelay: () => node(),
    createWaveShaper: () => node({ curve: null }),
    createChannelMerger: () => node(),
    createChannelSplitter: () => node(),
    createConvolver: () => node({ buffer: null, normalize: true }),
    createBuffer: () => ({ copyToChannel() {} }),
    createPeriodicWave: () => ({}),
    createOscillator: () => {
      const o = node({
        setPeriodicWave() {},
        start() {
          started.add(o);
        },
        stop() {
          started.delete(o);
        },
      });
      return o;
    },
  };
  return { ctx: ctx as unknown as BaseAudioContext, running: () => started.size };
}

const posted: unknown[] = [];

class FakeWorkletNode {
  port = { onmessage: null as unknown, postMessage: (m: unknown) => posted.push(m) };
  connect(to: unknown) {
    return to;
  }
  disconnect() {}
}

afterEach(() => {
  vi.unstubAllGlobals();
  posted.length = 0;
});

describe('FX-Rack abbauen', () => {
  it('stoppt die LFOs aller Module, wenn das Rack wegfällt', () => {
    const { ctx, running } = fakeContext();
    const rack = new FxRack(ctx, FX_REGISTRY.map((d) => createUnit(d.type)));
    expect(running()).toBeGreaterThan(0);
    rack.dispose();
    expect(running()).toBe(0);
  });

  it('stoppt die LFOs eines einzeln entfernten Moduls', () => {
    const { ctx, running } = fakeContext();
    const units = [createUnit('chorus'), createUnit('echo')];
    const rack = new FxRack(ctx, units);
    const all = running();
    rack.apply([units[1]], false);
    expect(running()).toBeLessThan(all);
    expect(running()).toBeGreaterThan(0);
    rack.apply([], false);
    expect(running()).toBe(0);
  });

  it('beendet die Worklet-Prozessoren der Dynamik-Module', () => {
    vi.stubGlobal('AudioWorkletNode', FakeWorkletNode);
    const { ctx } = fakeContext();
    markDspReady(ctx);
    const dyn = ['opto', 'fet', 'deesser', 'gate'];
    const rack = new FxRack(ctx, dyn.map((t) => createUnit(t)));
    expect(posted).toEqual([]);
    rack.dispose();
    // null = Signal an den Prozessor, sich zu beenden (process() liefert dann false)
    expect(posted.filter((m) => m === null)).toHaveLength(dyn.length);
  });
});
