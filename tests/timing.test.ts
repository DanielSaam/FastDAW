import { describe, expect, it } from 'vitest';
import { ChannelCompDsp, channelAutoMakeupDb } from '../src/audio/fxdsp';
import { rackLatency } from '../src/audio/fxrack';
import { masterLatency, planPdc } from '../src/audio/pdc';
import { autoMakeupDb, createComp } from '../src/comp';
import { createUnit } from '../src/fx/registry';
import { shaperLatencyFrames } from '../src/fx/shaper';
import { createFolder, createProject, createTrack } from '../src/model';

const SR = 48000;
const db = (x: number) => 20 * Math.log10(x);

function run(dsp: ChannelCompDsp, l: Float32Array, r: Float32Array = l): number {
  let gr = 0;
  for (let o = 0; o < l.length; o += 128) {
    const bl = l.subarray(o, o + 128);
    // Mono wie im Worklet: derselbe Block für beide Seiten
    gr = dsp.process(bl, r === l ? bl : r.subarray(o, o + 128), bl.length);
  }
  return gr;
}

function comp(p: Partial<ReturnType<typeof createComp>> = {}): ChannelCompDsp {
  const c = { ...createComp(), ...p };
  const d = new ChannelCompDsp(SR);
  d.set({ threshold: c.threshold, ratio: c.ratio, attack: c.attack, release: c.release, makeup: c.makeup });
  d.reset();
  return d;
}

describe('Kanal-Kompressor (Worklet statt DynamicsCompressorNode)', () => {
  it('verzögert nicht: ein Impuls kommt im selben Sample heraus', () => {
    const d = comp({ threshold: -40, ratio: 20 });
    const x = new Float32Array(1024);
    x[300] = 0.5;
    run(d, x);
    let at = 0;
    for (let i = 0; i < x.length; i++) if (Math.abs(x[i]) > Math.abs(x[at])) at = i;
    expect(at).toBe(300);
  });

  it('regelt im eingeschwungenen Zustand nach Kennlinie (Ratio 4, 12 dB über Threshold)', () => {
    const d = comp({ threshold: -20, ratio: 4, attack: 1, release: 100 });
    const n = SR / 2;
    const x = new Float32Array(n).fill(Math.pow(10, -8 / 20));
    const gr = run(d, x);
    expect(gr).toBeCloseTo(9, 1);
    // Ausgang = Eingang - GR + automatischer Ausgleich wie beim alten Knoten
    expect(db(x[n - 1])).toBeCloseTo(-8 - 9 + autoMakeupDb({ threshold: -20, ratio: 4 }), 1);
  });

  it('gleicht automatisch genauso aus wie DynamicsCompressorNode (autoMakeupDb)', () => {
    for (const [t, r] of [[-20, 4], [-30, 10], [-5, 2], [0, 4]]) expect(channelAutoMakeupDb(t, r)).toBeCloseTo(autoMakeupDb({ threshold: t, ratio: r }), 6);
  });

  it('unter dem Knie: keine Regelung, nur Make-up', () => {
    const d = comp({ threshold: -10, ratio: 4, makeup: 3 });
    const x = new Float32Array(4096).fill(0.01);
    expect(run(d, x)).toBe(0);
    expect(db(x[4095] / 0.01)).toBeCloseTo(3 + autoMakeupDb({ threshold: -10, ratio: 4 }), 3);
  });

  it('Stereo gekoppelt: beide Seiten bekommen dieselbe Regelung', () => {
    const d = comp({ threshold: -20, ratio: 8 });
    const l = new Float32Array(8192).fill(0.5);
    const r = new Float32Array(8192).fill(0.05);
    run(d, l, r);
    expect(l[8191] / r[8191]).toBeCloseTo(10, 4);
  });
});

describe('Laufzeitausgleich (PDC)', () => {
  const L = shaperLatencyFrames();

  it('TUBE und TAPE melden die Oversampling-Laufzeit, auch überbrückt; Dynamik-Module keine', () => {
    expect(L).toBe(192);
    expect(rackLatency([createUnit('tube')])).toBe(L);
    expect(rackLatency([{ ...createUnit('tape'), on: false }])).toBe(L);
    expect(rackLatency([createUnit('tube'), createUnit('tape'), createUnit('fet'), createUnit('opto')])).toBe(2 * L);
    expect(rackLatency([createUnit('reverb'), createUnit('echo'), createUnit('chorus')])).toBe(0);
  });

  it('Spuren ohne Laufzeit warten auf die langsamste', () => {
    const p = createProject();
    const a = createTrack(0);
    const b = createTrack(1);
    const c = createTrack(2);
    b.fx = [createUnit('tube')];
    c.fx = [createUnit('tube'), createUnit('tape')];
    p.tracks = [a, b, c];
    const plan = planPdc(p, p.tracks);
    expect(plan.max).toBe(2 * L);
    expect(plan.delays.get(a.id)).toBe(2 * L);
    expect(plan.delays.get(b.id)).toBe(L);
    expect(plan.delays.has(c.id)).toBe(false);
  });

  it('ohne Module mit Laufzeit: kein Ausgleich', () => {
    const p = createProject();
    p.tracks = [createTrack(0), createTrack(1)];
    p.tracks[1].fx = [createUnit('fet')];
    const plan = planPdc(p, p.tracks);
    expect(plan.max).toBe(0);
    expect(plan.delays.size).toBe(0);
  });

  it('Routing-Ordner: seine Laufzeit zählt für seine Spuren, er selbst bekommt keinen Ausgleich', () => {
    const p = createProject();
    const bus = createFolder('Drums', true);
    bus.fx = [createUnit('tape')];
    const kick = { ...createTrack(0), folderId: bus.id };
    const vox = createTrack(1);
    p.tracks = [bus, kick, vox];
    const plan = planPdc(p, p.tracks);
    expect(plan.max).toBe(L);
    expect(plan.delays.has(kick.id)).toBe(false);
    expect(plan.delays.get(vox.id)).toBe(L);
    expect(plan.delays.has(bus.id)).toBe(false);
  });

  it('Master: Rack und Limiter-Vorausschau', () => {
    const p = createProject();
    expect(masterLatency(p, SR)).toBe(0);
    p.master.limiter.on = true;
    expect(masterLatency(p, SR)).toBe(71);
    p.master.fx = [createUnit('tape')];
    expect(masterLatency(p, SR)).toBe(71 + L);
  });
});
