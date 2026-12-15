// FX-Rack einer Spur als Web-Audio-Kette. Liegt im Kanalzug hinter EQ und Kompressor und vor
// dem Fader (Insert-Punkt wie an der Konsole). Läuft live in der Engine und offline beim Export.
//
//   input ─ Platz 1 ─ Platz 2 ─ … ─ output        (leeres Rack: input ─ output)
//
// Jeder Platz: in ─┬─ Effekt ─ wet ─┬─ out
//                  └───── dry ──────┘
// IN schaltet klickfrei zwischen wet und dry um. Danach wird der Effekt vom Eingang getrennt,
// so rechnet ein überbrücktes Modul nicht mit (wie beim Kanal-Kompressor).
// Hat der Effekt eine Laufzeit (FxDef.latency, z. B. Oversampling), wartet der dry-Weg genauso
// lange: Die Spur behält ihre Lage, egal ob das Modul an oder aus ist (wie Bypass in Pro Tools),
// und beim Umschalten entsteht kein Kammfilter.
import { fxDef } from '../fx/registry';
import type { FxDef } from '../fx/types';
import type { FxProcessor, FxUnit } from '../fx/types';
import { unplug } from './unplug';

class Slot {
  readonly input: GainNode;
  readonly output: GainNode;
  private proc: FxProcessor;
  private wet: GainNode;
  private dry: GainNode;
  private key = '';
  private connected = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  /** latency = Laufzeit des Effekts in Samples; der dry-Weg wird genauso verzögert */
  constructor(private ctx: BaseAudioContext, proc: FxProcessor, u: FxUnit, latency = 0) {
    this.proc = proc;
    this.input = ctx.createGain();
    this.output = ctx.createGain();
    this.wet = ctx.createGain();
    this.dry = ctx.createGain();
    proc.output.connect(this.wet).connect(this.output);
    if (latency > 0) {
      const align = ctx.createDelay(0.05);
      align.delayTime.value = latency / ctx.sampleRate;
      this.input.connect(align).connect(this.dry);
    } else this.input.connect(this.dry);
    this.dry.connect(this.output);
    this.apply(u, false);
  }

  apply(u: FxUnit, smooth: boolean): void {
    const key = JSON.stringify(u);
    if (key === this.key) return;
    this.key = key;
    this.proc.apply(u.params, smooth);
    const now = this.ctx.currentTime;
    const set = (a: AudioParam, v: number) => (smooth ? a.setTargetAtTime(v, now, 0.015) : (a.value = v));
    if (u.on) {
      this.cancelTimer();
      this.connect(true);
    } else if (this.connected && this.timer === null) {
      if (!smooth) this.connect(false);
      else
        this.timer = setTimeout(() => {
          this.timer = null;
          this.connect(false);
        }, 120);
    }
    set(this.wet.gain, u.on ? 1 : 0);
    set(this.dry.gain, u.on ? 0 : 1);
  }

  setTempo(bpm: number): void {
    this.proc.setTempo?.(bpm);
  }

  /** Pegelreduktion (dB) für das Meter der Frontplatte; 0, wenn überbrückt */
  get reduction(): number {
    return this.connected ? (this.proc.reduction ?? 0) : 0;
  }

  /** Frisch gelerntes Rauschbild (DENOISER), einmal abholbar */
  takeLearned(): number[] | null {
    return this.proc.takeLearned?.() ?? null;
  }

  /** Rechnet der Effekt gerade (Eingang verbunden)? */
  get active(): boolean {
    return this.connected;
  }

  private connect(on: boolean): void {
    if (on === this.connected) return;
    if (on) this.input.connect(this.proc.input);
    else unplug(this.input, this.proc.input, 'FX-Slot');
    this.connected = on;
  }

  private cancelTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  dispose(): void {
    this.cancelTimer();
    this.input.disconnect();
    this.output.disconnect();
    this.proc.dispose?.();
  }
}

/** Laufzeit (Samples) eines Moduls, unabhängig von IN: Der dry-Weg wartet genauso lange. */
function unitLatency(def: FxDef, u: FxUnit): number {
  return Math.max(0, def.latency?.(u.params) ?? 0);
}

/** Laufzeit (Samples) eines ganzen Racks: Summe aller Module, auch überbrückter. */
export function rackLatency(units: readonly FxUnit[]): number {
  let n = 0;
  for (const u of units) {
    const def = fxDef(u.type);
    if (def) n += unitLatency(def, u);
  }
  return n;
}

export class FxRack {
  readonly input: GainNode;
  readonly output: GainNode;
  private slots = new Map<string, Slot>();
  private order = '';
  private rewireTimer: ReturnType<typeof setTimeout> | null = null;
  private bpm = 120;

  /** Entfernte Plätze, die beim nächsten Umstecken abgebaut werden */
  private removed: Slot[] = [];

  constructor(private ctx: BaseAudioContext, units: FxUnit[]) {
    this.input = ctx.createGain();
    this.output = ctx.createGain();
    this.input.connect(this.output);
    this.apply(units, false);
  }

  /** Gleicht das Rack mit den Modulen der Spur ab: neue einsetzen, alte entfernen, Reihenfolge, Werte. */
  apply(units: FxUnit[], smooth = true): void {
    const keep = new Set<string>();
    for (const u of units) {
      let slot = this.slots.get(u.id);
      if (!slot) {
        const def = fxDef(u.type);
        if (!def) continue;
        slot = new Slot(this.ctx, def.create(this.ctx), u, unitLatency(def, u));
        slot.setTempo(this.bpm);
        this.slots.set(u.id, slot);
      } else slot.apply(u, smooth);
      keep.add(u.id);
    }
    for (const [id, slot] of this.slots) {
      if (!keep.has(id)) {
        this.removed.push(slot);
        this.slots.delete(id);
      }
    }
    const order = units.filter((u) => keep.has(u.id)).map((u) => u.id).join(',');
    if (order === this.order) return;
    this.order = order;
    if (!smooth) {
      this.rewire();
      return;
    }
    // Umstecken klickfrei: Ausgang kurz zu, neu verdrahten, wieder auf
    const g = this.output.gain;
    const now = this.ctx.currentTime;
    g.cancelScheduledValues(now);
    g.setTargetAtTime(0, now, 0.005);
    if (this.rewireTimer !== null) clearTimeout(this.rewireTimer);
    this.rewireTimer = setTimeout(() => {
      this.rewireTimer = null;
      this.rewire();
      g.cancelScheduledValues(this.ctx.currentTime);
      g.setTargetAtTime(1, this.ctx.currentTime, 0.005);
    }, 30);
  }

  /** Songtempo an alle Module weitergeben (für Tempo-Sync) */
  setTempo(bpm: number): void {
    if (bpm === this.bpm) return;
    this.bpm = bpm;
    for (const s of this.slots.values()) s.setTempo(bpm);
  }

  /** Plätze in der zuletzt übernommenen Reihenfolge */
  private chain(): Slot[] {
    return this.order ? this.order.split(',').map((id) => this.slots.get(id)!).filter(Boolean) : [];
  }

  private rewire(): void {
    for (const s of this.removed) s.dispose();
    this.removed = [];
    const chain = this.chain();
    this.input.disconnect();
    for (const s of chain) s.output.disconnect();
    let prev: AudioNode = this.input;
    for (const s of chain) {
      prev.connect(s.input);
      prev = s.output;
    }
    prev.connect(this.output);
  }

  /** Pegelreduktion (dB) eines Moduls, für Meter auf der Frontplatte */
  reduction(unitId: string): number {
    return this.slots.get(unitId)?.reduction ?? 0;
  }

  /** Frisch gelerntes Rauschbild eines DENOISER-Moduls (einmal abholbar) */
  learned(unitId: string): number[] | null {
    return this.slots.get(unitId)?.takeLearned() ?? null;
  }

  /** Anzahl der Module, die gerade rechnen */
  get activeCount(): number {
    let n = 0;
    for (const s of this.slots.values()) if (s.active) n++;
    return n;
  }

  dispose(): void {
    if (this.rewireTimer !== null) clearTimeout(this.rewireTimer);
    this.rewireTimer = null;
    for (const s of [...this.slots.values(), ...this.removed]) s.dispose();
    this.slots.clear();
    this.removed = [];
    this.input.disconnect();
    this.output.disconnect();
  }
}
