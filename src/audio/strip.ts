// Kanalzug (EQ + Kompressor) als ein Web-Audio-Knoten. Läuft live in der Engine und offline beim
// WAV-Export, damit der Bounce exakt so klingt wie die Wiedergabe.
//
//   input ─┬─ Kanalzug-Worklet (ch-strip: EQ und DYN in Signalreihenfolge) ─ wet ─┬─ output
//          └────────────────────────────── dry ──────────────────────────────────┘
//
// Die Rechnung steckt in stripdsp.ts. EQ IN, DYN IN, PRE EQ und alle Regler wirken im Worklet und
// blenden dort weich über. Verändert der Kanalzug das Signal gar nicht (EQ aus oder neutral und
// DYN aus), blendet die Kette auf dry und trennt den Worklet danach vom Eingang: ein neutraler
// Kanalzug kostet so keine Rechenzeit (wichtig bei vielen Spuren).
import type { ChannelComp } from '../comp';
import { type ChannelEq, eqFilters, filterActive } from '../eq';
import { WorkletFx } from '../fx/workletfx';
import type { StripParams } from './stripdsp';
import { unplug } from './unplug';

/** Zeit für die wet/dry-Überblendung, bevor ein neutraler Kanalzug abgetrennt wird */
const BYPASS_MS = 120;

/** Rechnet der Kanalzug mit diesen Einstellungen überhaupt etwas? */
export function stripActive(eq: ChannelEq, comp: ChannelComp): boolean {
  return comp.on || (eq.on && eqFilters(eq).some((f) => filterActive(eq, f)));
}

export class ChannelStrip {
  readonly input: GainNode;
  readonly output: GainNode;
  private proc: WorkletFx;
  private wet: GainNode;
  private dry: GainNode;
  private key = '';
  private compOn = false;
  private wetConnected = false;
  private bypassTimer: ReturnType<typeof setTimeout> | null = null;

  /** channels = 1 für Mono-Spuren: Kette bleibt einkanalig */
  constructor(
    private ctx: BaseAudioContext,
    eq: ChannelEq,
    comp: ChannelComp,
    channels: 1 | 2 = 2,
  ) {
    this.input = ctx.createGain();
    this.output = ctx.createGain();
    this.proc = new WorkletFx(ctx, 'ch-strip', channels);
    this.wet = ctx.createGain();
    this.dry = ctx.createGain();
    this.proc.output.connect(this.wet).connect(this.output);
    this.input.connect(this.dry).connect(this.output);
    this.apply(eq, comp, false);
  }

  /** Überträgt EQ und Kompressor. smooth = weich überblenden (live), sonst sofort (Export). */
  apply(eq: ChannelEq, comp: ChannelComp, smooth = true): void {
    const params: StripParams = { eq, comp };
    const key = JSON.stringify(params);
    if (key === this.key) return;
    this.key = key;
    this.compOn = comp.on;
    const on = stripActive(eq, comp);
    // Der Worklet bekommt auch im Bypass die Werte, damit er beim Zuschalten sofort stimmt
    this.proc.apply(params);
    const now = this.ctx.currentTime;
    const set = (p: AudioParam, v: number) => {
      if (smooth) p.setTargetAtTime(v, now, 0.015);
      else p.value = v;
    };
    if (on) {
      if (this.bypassTimer !== null) clearTimeout(this.bypassTimer);
      this.bypassTimer = null;
      this.connectWet(true);
    } else if (this.wetConnected && this.bypassTimer === null) {
      if (!smooth) this.connectWet(false);
      else
        this.bypassTimer = setTimeout(() => {
          this.bypassTimer = null;
          this.connectWet(false);
        }, BYPASS_MS);
    }
    set(this.wet.gain, on ? 1 : 0);
    set(this.dry.gain, on ? 0 : 1);
  }

  /** Rechnet der Kanalzug gerade (Worklet am Eingang)? */
  get active(): boolean {
    return this.wetConnected;
  }

  /** Aktuelle Pegelreduktion des Kompressors in dB (positiv), 0 wenn DYN aus. */
  get reduction(): number {
    return this.compOn ? this.proc.reduction : 0;
  }

  private connectWet(on: boolean): void {
    if (on === this.wetConnected) return;
    if (on) this.input.connect(this.proc.input);
    else unplug(this.input, this.proc.input, 'Kanalzug EQ/DYN');
    this.wetConnected = on;
  }

  /** Vor dem Wegwerfen: anstehendes Abtrennen abbrechen, Worklet beenden. */
  dispose(): void {
    if (this.bypassTimer !== null) clearTimeout(this.bypassTimer);
    this.bypassTimer = null;
    this.output.disconnect();
    this.proc.dispose();
  }
}
