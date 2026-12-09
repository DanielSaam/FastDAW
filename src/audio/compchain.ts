// Kanal-Kompressor als Web-Audio-Kette. Läuft live in der Engine und offline beim WAV-Export.
//
//   input ─┬─ Kompressor (DSP-Worklet, ch-comp) ─ wet ─┬─ output
//          └──────────────────── dry ────────────────────┘
//
// Der Kompressor rechnet im DSP-Worklet (ChannelCompDsp in fxdsp.ts) ohne Vorausschau. Der frühere
// DynamicsCompressorNode verzögerte die Spur in Chrome fest um 6 ms (288 Samples bei 48 kHz), so
// lag jede Spur mit DYN IN gegen alle anderen versetzt. Mono-Spuren rechnen einkanalig.
//
// DYN IN blendet zwischen wet und dry über (klickfrei). Danach wird der Kompressor vom Eingang
// getrennt, damit ein ausgeschalteter Kompressor keine Rechenzeit kostet (wichtig bei vielen Spuren).
import type { ChannelComp } from '../comp';
import { WorkletFx } from '../fx/workletfx';
import type { EqChain } from './eqchain';

/** Reglerwerte für den Worklet (ms und dB wie im Modell) */
function compParams(c: ChannelComp): Record<string, number> {
  return { threshold: c.threshold, ratio: c.ratio, attack: c.attack, release: c.release, makeup: c.makeup };
}

export class CompChain {
  readonly input: GainNode;
  readonly output: GainNode;
  private proc: WorkletFx;
  private wet: GainNode;
  private dry: GainNode;
  private key = '';
  private on = false;
  private wetConnected = false;
  private bypassTimer: ReturnType<typeof setTimeout> | null = null;

  /** channels = 1 für Mono-Spuren: Kette bleibt einkanalig */
  constructor(private ctx: BaseAudioContext, c: ChannelComp, channels: 1 | 2 = 2) {
    this.input = ctx.createGain();
    this.output = ctx.createGain();
    this.proc = new WorkletFx(ctx, 'ch-comp', channels);
    this.wet = ctx.createGain();
    this.dry = ctx.createGain();
    this.proc.output.connect(this.wet).connect(this.output);
    this.input.connect(this.dry).connect(this.output);
    this.apply(c, false);
  }

  apply(c: ChannelComp, smooth = true): void {
    const key = JSON.stringify(c);
    if (key === this.key) return;
    this.key = key;
    this.on = c.on;
    this.proc.apply(compParams(c));
    const now = this.ctx.currentTime;
    const set = (p: AudioParam, v: number) => {
      if (smooth) p.setTargetAtTime(v, now, 0.015);
      else p.value = v;
    };
    if (c.on) {
      if (this.bypassTimer !== null) clearTimeout(this.bypassTimer);
      this.bypassTimer = null;
      this.connectWet(true);
    } else if (this.wetConnected && this.bypassTimer === null) {
      if (!smooth) this.connectWet(false);
      else
        this.bypassTimer = setTimeout(() => {
          this.bypassTimer = null;
          this.connectWet(false);
        }, 120);
    }
    set(this.wet.gain, c.on ? 1 : 0);
    set(this.dry.gain, c.on ? 0 : 1);
  }

  /** Rechnet der Kompressor gerade (Eingang verbunden)? */
  get active(): boolean {
    return this.wetConnected;
  }

  private connectWet(on: boolean): void {
    if (on === this.wetConnected) return;
    if (on) this.input.connect(this.proc.input);
    else this.input.disconnect(this.proc.input);
    this.wetConnected = on;
  }

  /** Vor dem Wegwerfen: anstehendes Abtrennen abbrechen, Worklet beenden. */
  dispose(): void {
    if (this.bypassTimer !== null) clearTimeout(this.bypassTimer);
    this.bypassTimer = null;
    this.output.disconnect();
    this.proc.dispose();
  }

  /** Aktuelle Pegelreduktion in dB (positiv), 0 wenn überbrückt. */
  get reduction(): number {
    return this.on ? this.proc.reduction : 0;
  }
}

/**
 * Verdrahtet Kanaleingang, EQ und Kompressor in der gewählten Reihenfolge und führt das
 * Ergebnis auf dest. Vorherige Verbindungen der beteiligten Ausgänge werden gelöst.
 */
export function wireDynamics(input: AudioNode, eq: EqChain, comp: CompChain, preEq: boolean, dest: AudioNode): void {
  input.disconnect();
  eq.output.disconnect();
  comp.output.disconnect();
  if (preEq) {
    input.connect(comp.input);
    comp.output.connect(eq.input);
    eq.output.connect(dest);
  } else {
    input.connect(eq.input);
    eq.output.connect(comp.input);
    comp.output.connect(dest);
  }
}
