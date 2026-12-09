// Kanal-EQ als Web-Audio-Kette. Dieselbe Klasse läuft live in der Engine und offline beim
// WAV-Export, damit der Bounce exakt so klingt wie die Wiedergabe.
//
//   input ─┬─ Hochpass ─ Band 1 … Band n ─ wet ─┬─ output
//          └──────────────── dry ──────────────┘
//
// EQ IN blendet zwischen wet und dry über (klickfrei), statt die Kette umzustecken.
//
// Damit viele Spuren aufs Handy passen, rechnet nur, was den Klang auch verändert: Bänder auf
// 0 dB und ein ausgeschalteter Hochpass werden aus der Kette genommen (ein Glockenfilter mit
// 0 dB ist mathematisch neutral, das Umstecken ist also unhörbar). Ist der EQ ganz aus, wird
// die Kette nach der Überblendung vom Eingang getrennt. Der Browser überspringt Knoten, die
// nur Stille bekommen, sobald ihr Nachklingen vorbei ist.
import { type ChannelEq, type FilterSetting, eqFilters } from '../eq';

/** Zeit für die wet/dry-Überblendung, bevor eine ausgeschaltete Kette abgetrennt wird */
const BYPASS_MS = 120;

/** Verändert dieser Filter das Signal? Index 0 ist immer der Hochpass. */
export function filterActive(eq: ChannelEq, s: FilterSetting, index: number): boolean {
  if (index === 0) return eq.hpf > 0;
  if (s.type === 'peaking' || s.type === 'lowshelf' || s.type === 'highshelf') return s.gain !== 0;
  return true;
}

export class EqChain {
  readonly input: GainNode;
  readonly output: GainNode;
  private filters: BiquadFilterNode[] = [];
  private wet: GainNode;
  private dry: GainNode;
  private key = '';
  /** Aktuell verkettete Filter (Indizes), '' = keiner */
  private wiring: string | null = null;
  private wetConnected = false;
  private bypassTimer: ReturnType<typeof setTimeout> | null = null;
  /** Bei einem Modellwechsel baut die Engine die Kette neu (andere Bänder). */
  readonly model: ChannelEq['model'];

  constructor(private ctx: BaseAudioContext, eq: ChannelEq) {
    this.model = eq.model;
    this.input = ctx.createGain();
    this.output = ctx.createGain();
    this.wet = ctx.createGain();
    this.dry = ctx.createGain();
    for (let i = 0; i < eqFilters(eq).length; i++) this.filters.push(ctx.createBiquadFilter());
    this.wet.connect(this.output);
    this.input.connect(this.dry).connect(this.output);
    this.apply(eq, false);
  }

  /** Anzahl der Filter, die gerade tatsächlich rechnen (für Tests und die Performance-Messung). */
  get activeFilters(): number {
    return this.wetConnected && this.wiring ? this.wiring.split(',').length : 0;
  }

  /** Überträgt die EQ-Einstellungen. smooth = kurze Rampen gegen Knackser beim Drehen. */
  apply(eq: ChannelEq, smooth = true): void {
    const key = JSON.stringify(eq);
    if (key === this.key) return;
    this.key = key;
    const now = this.ctx.currentTime;
    const set = (p: AudioParam, v: number) => {
      if (smooth) p.setTargetAtTime(v, now, 0.015);
      else p.value = v;
    };
    const settings = eqFilters(eq);
    const active: number[] = [];
    settings.forEach((s, i) => {
      const f = this.filters[i];
      if (!f) return;
      if (f.type !== s.type) f.type = s.type;
      // Neu eingesteckte Filter springen direkt auf ihren Wert, Rampen nur bei laufenden
      const live = smooth && this.wiring?.split(',').includes(String(i));
      if (live) {
        set(f.frequency, s.frequency);
        set(f.Q, s.Q);
        set(f.gain, s.gain);
      } else {
        f.frequency.value = s.frequency;
        f.Q.value = s.Q;
        f.gain.value = s.gain;
      }
      if (filterActive(eq, s, i)) active.push(i);
    });
    this.rewire(active.join(','));
    if (eq.on) {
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
    set(this.wet.gain, eq.on ? 1 : 0);
    set(this.dry.gain, eq.on ? 0 : 1);
  }

  /** Steckt die Filterkette zwischen Eingang und wet neu (nur aktive Filter). */
  private rewire(wiring: string): void {
    if (wiring === this.wiring) return;
    const wasConnected = this.wetConnected;
    if (wasConnected) this.connectWet(false);
    for (const f of this.filters) f.disconnect();
    this.wiring = wiring;
    let node: AudioNode | null = null;
    for (const i of wiring ? wiring.split(',').map(Number) : []) {
      if (node) node.connect(this.filters[i]);
      node = this.filters[i];
    }
    (node ?? null)?.connect(this.wet);
    if (wasConnected) this.connectWet(true);
  }

  /** Verbindet bzw. trennt den Eingang von der wet-Seite. */
  private connectWet(on: boolean): void {
    if (on === this.wetConnected) return;
    const first = this.wiring ? this.filters[Number(this.wiring.split(',')[0])] : this.wet;
    if (on) this.input.connect(first);
    else this.input.disconnect(first);
    this.wetConnected = on;
  }

  disconnect(): void {
    if (this.bypassTimer !== null) clearTimeout(this.bypassTimer);
    this.bypassTimer = null;
    this.output.disconnect();
  }
}
