// AUX-Wege als Web-Audio-Ketten: die Send-Abgriffe eines Kanalzugs und die Return-Kanäle.
// Läuft live in der Engine und offline beim WAV-Export. Signalweg siehe auxsend.ts.
import { type AuxReturn, type Send, sendGain, sendOpen } from '../auxsend';
import { dbToGain } from '../model';
import { FxRack } from './fxrack';
import { unplug } from './unplug';

/** Zeit (ms), nach der ein zugedrehter Weg wirklich getrennt wird (erst klickfrei ausblenden) */
const UNPLUG_MS = 120;

/**
 * Die Sends eines Kanalzugs. Jeder Send ist ein Pegelsteller, der je nach PRE/POST am Abgriff
 * vor oder hinter dem Fader hängt. Ein zugedrehter Send wird abgezogen und rechnet nicht.
 */
export class ChannelSends {
  private gains: GainNode[];
  private source: (AudioNode | null)[];
  private timers: (ReturnType<typeof setTimeout> | null)[];

  constructor(private ctx: BaseAudioContext, private pre: AudioNode, private post: AudioNode, returns: readonly AudioNode[]) {
    this.gains = returns.map((r) => {
      const g = ctx.createGain();
      g.gain.value = 0;
      g.connect(r);
      return g;
    });
    this.source = returns.map(() => null);
    this.timers = returns.map(() => null);
  }

  /**
   * Bringt die Sends auf Stand. Mit `auto` steuert die Automation den Pegel eines Sends selbst
   * (auto.level[i] = true: Pegel nicht anfassen); auto.open[i] sagt, ob er eingesteckt bleibt.
   */
  apply(sends: readonly Send[], smooth = true, auto?: { level: readonly boolean[]; open: readonly boolean[] }): void {
    const now = this.ctx.currentTime;
    this.gains.forEach((g, i) => {
      const s = sends[i];
      const automated = !!auto?.level[i];
      const open = automated ? !!auto?.open[i] : !!s && sendOpen(s);
      const want = s && open ? (s.pre ? this.pre : this.post) : null;
      if (!automated) {
        const level = s ? sendGain(s) : 0;
        if (smooth) g.gain.setTargetAtTime(level, now, 0.015);
        else g.gain.value = level;
      }
      if (want) {
        this.cancel(i);
        this.plug(i, want);
      } else if (this.source[i] && this.timers[i] === null) {
        if (!smooth) this.plug(i, null);
        else
          this.timers[i] = setTimeout(() => {
            this.timers[i] = null;
            this.plug(i, null);
          }, UNPLUG_MS);
      }
    });
  }

  private plug(i: number, to: AudioNode | null): void {
    const from = this.source[i];
    if (from === to) return;
    if (from) unplug(from, this.gains[i], 'Send');
    if (to) to.connect(this.gains[i]);
    this.source[i] = to;
  }

  private cancel(i: number): void {
    const t = this.timers[i];
    if (t !== null) clearTimeout(t);
    this.timers[i] = null;
  }

  /** Pegelsteller eines Sends (Ziel der Send-Automation) */
  param(i: number): AudioParam {
    return this.gains[i].gain;
  }

  /** Wie viele Sends gerade Signal abgreifen */
  get openCount(): number {
    return this.source.filter(Boolean).length;
  }

  dispose(): void {
    this.gains.forEach((g, i) => {
      this.cancel(i);
      this.plug(i, null);
      g.disconnect();
    });
  }
}

/** Ein Return-Kanal: Sammelschiene der Sends, FX-Rack, Fader, Mute. */
export class ReturnChain {
  /** Hier kommen die Sends der Kanäle an */
  readonly input: GainNode;
  readonly output: GainNode;
  readonly rack: FxRack;
  private fader: GainNode;
  private connected = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private ctx: BaseAudioContext, r: AuxReturn, active: boolean, bpm: number) {
    this.input = ctx.createGain();
    this.rack = new FxRack(ctx, r.fx);
    this.fader = ctx.createGain();
    this.output = ctx.createGain();
    this.rack.output.connect(this.fader).connect(this.output);
    this.apply(r, active, bpm, false);
  }

  /** active: Der Return bekommt Signal und ist zu hören (siehe returnActive). Sonst wird er abgezogen. */
  apply(r: AuxReturn, active: boolean, bpm: number, smooth = true): void {
    this.rack.setTempo(bpm);
    this.rack.apply(r.fx, smooth);
    const g = r.mute ? 0 : dbToGain(r.volumeDb);
    if (smooth) this.fader.gain.setTargetAtTime(g, this.ctx.currentTime, 0.01);
    else this.fader.gain.value = g;
    if (active) {
      if (this.timer !== null) clearTimeout(this.timer);
      this.timer = null;
      this.connect(true);
    } else if (this.connected && this.timer === null) {
      if (!smooth) this.connect(false);
      else
        this.timer = setTimeout(() => {
          this.timer = null;
          this.connect(false);
        }, UNPLUG_MS);
    }
  }

  /** Rechnet der Return gerade (Eingang am Rack)? */
  get active(): boolean {
    return this.connected;
  }

  private connect(on: boolean): void {
    if (on === this.connected) return;
    if (on) this.input.connect(this.rack.input);
    else unplug(this.input, this.rack.input, 'Aux-Return');
    this.connected = on;
  }
}
