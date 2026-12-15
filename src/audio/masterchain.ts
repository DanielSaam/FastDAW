// Master-Sektion als Web-Audio-Kette. Läuft live in der Engine und offline beim WAV-Export.
//
//   input ─ INPUT+EQ ─ BUS COMP ─ FX-Rack ─ STEREO ─ Fader ─ LIMIT ─ output
//       └──────────── VERGLEICH (Bypass mit Lautheitsausgleich) ─────────┘
//
// Jede Stufe steckt in einem Insert mit IN-Taste: wet/dry klickfrei umschalten und danach den
// Effekt vom Eingang trennen, damit eine überbrückte Stufe keine Rechenzeit kostet. INPUT+EQ ist
// immer eingesteckt (Trim und Phase wirken auch bei EQ aus), die EQ-Taste blendet im Worklet.
// Alle Stufen außer dem Fader rechnen im AudioWorklet (masterdsp.ts, masteringdsp.ts). Ist der
// Worklet nicht geladen (sehr alter Browser), bleiben sie einfach durchgeschaltet.
import { type MasterBus, widthMatrix } from '../master';
import type { MasterEqParams, StereoParams } from './masteringdsp';
import { dbToGain } from '../model';
import { FxRack } from './fxrack';
import workletUrl from './dsp-worklet.ts?worker&url';
import { markDspReady } from './dspstate';
import { unplug } from './unplug';

interface Proc {
  input: AudioNode;
  output: AudioNode;
}

/** Ein Platz mit IN-Taste. Ohne Effekt (proc = null) ist er nur ein Durchgang. */
export class Insert {
  readonly input: GainNode;
  readonly output: GainNode;
  private wet: GainNode;
  private dry: GainNode;
  private proc: Proc | null = null;
  private on = false;
  private connected = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private ctx: BaseAudioContext) {
    this.input = ctx.createGain();
    this.output = ctx.createGain();
    this.wet = ctx.createGain();
    this.dry = ctx.createGain();
    this.wet.gain.value = 0;
    this.wet.connect(this.output);
    this.input.connect(this.dry).connect(this.output);
  }

  /** Effekt einsetzen (z. B. sobald der Worklet geladen ist) */
  setProc(proc: Proc): void {
    this.proc = proc;
    proc.output.connect(this.wet);
    const on = this.on;
    this.on = !on;
    this.set(on, false);
  }

  set(on: boolean, smooth: boolean): void {
    const active = on && this.proc !== null;
    if (on === this.on && active === this.connected) return;
    this.on = on;
    const now = this.ctx.currentTime;
    const ramp = (a: AudioParam, v: number) => (smooth ? a.setTargetAtTime(v, now, 0.015) : (a.value = v));
    if (active) {
      this.cancel();
      this.connect(true);
    } else if (this.connected && this.timer === null) {
      if (!smooth) this.connect(false);
      else
        this.timer = setTimeout(() => {
          this.timer = null;
          this.connect(false);
        }, 120);
    }
    ramp(this.wet.gain, active ? 1 : 0);
    ramp(this.dry.gain, active ? 0 : 1);
  }

  /** Rechnet der Effekt gerade? */
  get active(): boolean {
    return this.connected;
  }

  private connect(on: boolean): void {
    if (on === this.connected || !this.proc) return;
    if (on) this.input.connect(this.proc.input);
    else unplug(this.input, this.proc.input, 'Master-Insert');
    this.connected = on;
  }

  private cancel(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  dispose(): void {
    this.cancel();
    this.input.disconnect();
    this.output.disconnect();
  }
}

/** Mitte/Seite-Matrix für die Stereobreite (und den MONO-Abhörschalter). */
export class StereoMatrix implements Proc {
  readonly input: GainNode;
  readonly output: ChannelMergerNode;
  private a: GainNode[];
  private b: GainNode[];

  constructor(private ctx: BaseAudioContext, amount: number) {
    this.input = ctx.createGain();
    this.input.channelCount = 2;
    this.input.channelCountMode = 'explicit';
    this.input.channelInterpretation = 'speakers';
    const split = ctx.createChannelSplitter(2);
    this.output = ctx.createChannelMerger(2);
    this.input.connect(split);
    // a: gleicher Kanal, b: Übersprechen vom anderen Kanal
    this.a = [ctx.createGain(), ctx.createGain()];
    this.b = [ctx.createGain(), ctx.createGain()];
    split.connect(this.a[0], 0).connect(this.output, 0, 0);
    split.connect(this.a[1], 1).connect(this.output, 0, 1);
    split.connect(this.b[0], 1).connect(this.output, 0, 0);
    split.connect(this.b[1], 0).connect(this.output, 0, 1);
    this.apply(amount, false);
  }

  apply(amount: number, smooth: boolean): void {
    const { a, b } = widthMatrix(amount);
    const now = this.ctx.currentTime;
    for (const [g, v] of [
      [this.a[0], a],
      [this.a[1], a],
      [this.b[0], b],
      [this.b[1], b],
    ] as const) {
      if (smooth) g.gain.setTargetAtTime(v, now, 0.02);
      else g.gain.value = v;
    }
  }
}

const loaded = new WeakSet<BaseAudioContext>();

/**
 * Lädt den DSP-Worklet (Bus-Kompressor, Limiter, Dynamik-Module des FX-Racks) in einen Kontext.
 * false, wenn das nicht geht.
 */
export async function loadMasterDsp(ctx: BaseAudioContext): Promise<boolean> {
  if (loaded.has(ctx)) return true;
  try {
    await ctx.audioWorklet.addModule(workletUrl);
    loaded.add(ctx);
    markDspReady(ctx);
    return true;
  } catch (e) {
    console.warn('Master-DSP nicht verfügbar', e);
    return false;
  }
}

function compParams(m: MasterBus) {
  const { threshold, ratio, attack, release, makeup, mix, scHpf } = m.comp;
  return { threshold, ratio, attack, release, makeup, mix, scHpf };
}

function eqParams(m: MasterBus): MasterEqParams {
  return { input: m.input, eq: m.eq };
}

function stereoParams(m: MasterBus): StereoParams {
  return { amount: m.width.amount, bassMono: m.width.bassMono };
}

function limitParams(m: MasterBus) {
  return { gain: m.limiter.gain, ceiling: m.limiter.ceiling };
}

export class MasterChain {
  readonly input: GainNode;
  readonly output: GainNode;
  readonly rack: FxRack;
  private pre: Insert;
  private comp: Insert;
  private width: Insert;
  private fader: GainNode;
  private limiter: Insert;
  /** VERGLEICH: Ausgang der Kette und Umweg am ganzen Master vorbei */
  private wet: GainNode;
  private bypass: GainNode;
  private compare = false;
  private eqNode: AudioWorkletNode | null = null;
  private stereoNode: AudioWorkletNode | null = null;
  private compNode: AudioWorkletNode | null = null;
  private limNode: AudioWorkletNode | null = null;
  private key = { eq: '', stereo: '', comp: '', limit: '' };
  private m: MasterBus;
  /** Zuletzt gemeldete Pegelreduktion (dB) von Kompressor und Limiter */
  compGr = 0;
  limitGr = 0;

  constructor(private ctx: BaseAudioContext, m: MasterBus, masterDb: number, private report = true) {
    this.m = m;
    this.input = ctx.createGain();
    this.pre = new Insert(ctx);
    this.comp = new Insert(ctx);
    this.rack = new FxRack(ctx, m.fx);
    this.width = new Insert(ctx);
    this.fader = ctx.createGain();
    this.limiter = new Insert(ctx);
    this.wet = ctx.createGain();
    this.bypass = ctx.createGain();
    this.bypass.gain.value = 0;
    this.output = ctx.createGain();
    this.input.connect(this.pre.input);
    this.pre.output.connect(this.comp.input);
    this.comp.output.connect(this.rack.input);
    this.rack.output.connect(this.width.input);
    this.width.output.connect(this.fader).connect(this.limiter.input);
    this.limiter.output.connect(this.wet).connect(this.output);
    this.apply(m, masterDb, false);
  }

  /**
   * VERGLEICH: ganze Master-Sektion umgehen, das unbearbeitete Signal um gainDb angehoben bzw.
   * abgesenkt (Lautheitsausgleich), damit man den Klang und nicht die Lautstärke vergleicht.
   */
  setCompare(on: boolean, gainDb: number): void {
    const now = this.ctx.currentTime;
    if (on && !this.compare) this.input.connect(this.bypass).connect(this.output);
    this.compare = on;
    this.wet.gain.setTargetAtTime(on ? 0 : 1, now, 0.015);
    this.bypass.gain.setTargetAtTime(on ? dbToGain(gainDb) : 0, now, 0.015);
  }

  get comparing(): boolean {
    return this.compare;
  }

  /** Kompressor und Limiter einsetzen; vorher loadMasterDsp(ctx) abwarten. */
  attachDsp(): void {
    if (this.compNode) return;
    const node = (name: string, params: object, onGr: (gr: number) => void) => {
      const n = new AudioWorkletNode(this.ctx, name, {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        channelCount: 2,
        channelCountMode: 'explicit',
        channelInterpretation: 'speakers',
        processorOptions: { params, report: this.report },
      });
      if (this.report) n.port.onmessage = (e: MessageEvent<number>) => onGr(e.data);
      return n;
    };
    const quiet = () => {};
    this.eqNode = node('master-eq', eqParams(this.m), quiet);
    this.stereoNode = node('master-stereo', stereoParams(this.m), quiet);
    this.compNode = node('bus-comp', compParams(this.m), (gr) => (this.compGr = gr));
    this.limNode = node('bus-limiter', limitParams(this.m), (gr) => (this.limitGr = gr));
    this.key.eq = JSON.stringify(eqParams(this.m));
    this.key.stereo = JSON.stringify(stereoParams(this.m));
    this.key.comp = JSON.stringify(compParams(this.m));
    this.key.limit = JSON.stringify(limitParams(this.m));
    this.pre.setProc({ input: this.eqNode, output: this.eqNode });
    this.width.setProc({ input: this.stereoNode, output: this.stereoNode });
    this.comp.setProc({ input: this.compNode, output: this.compNode });
    this.limiter.setProc({ input: this.limNode, output: this.limNode });
  }

  apply(m: MasterBus, masterDb: number, smooth = true): void {
    this.m = m;
    this.pre.set(true, smooth);
    this.comp.set(m.comp.on, smooth);
    this.limiter.set(m.limiter.on, smooth);
    this.width.set(m.width.on, smooth);
    this.rack.apply(m.fx, smooth);
    const send = (node: AudioWorkletNode | null, k: 'eq' | 'stereo', params: object) => {
      const key = JSON.stringify(params);
      if (node && key !== this.key[k]) {
        this.key[k] = key;
        node.port.postMessage(params);
      }
    };
    send(this.eqNode, 'eq', eqParams(m));
    send(this.stereoNode, 'stereo', stereoParams(m));
    const g = dbToGain(masterDb);
    if (smooth) this.fader.gain.setTargetAtTime(g, this.ctx.currentTime, 0.01);
    else this.fader.gain.value = g;
    if (!m.comp.on) this.compGr = 0;
    if (!m.limiter.on) this.limitGr = 0;
    const ck = JSON.stringify(compParams(m));
    if (this.compNode && ck !== this.key.comp) {
      this.key.comp = ck;
      this.compNode.port.postMessage(compParams(m));
    }
    const lk = JSON.stringify(limitParams(m));
    if (this.limNode && lk !== this.key.limit) {
      this.key.limit = lk;
      this.limNode.port.postMessage(limitParams(m));
    }
  }

  /** Wie viele Stufen gerade rechnen (für Tests und die Lastanzeige) */
  get activeStages(): number {
    return [this.comp, this.width, this.limiter].filter((s) => s.active).length + this.rack.activeCount;
  }

  /** Rechnet der EQ-/Input-Worklet? (für Tests) */
  get preActive(): boolean {
    return this.pre.active;
  }
}
