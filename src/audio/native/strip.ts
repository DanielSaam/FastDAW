// Kanalzug (EQ + Kompressor) für die native Engine: Die EQ-Modelle bleiben hier in TypeScript
// (eqFilters), Rust bekommt die fertigen Filter (src-tauri/src/audio/strip.rs).
import type { ChannelComp } from '../../comp';
import { type ChannelEq, eqFilters, filterActive } from '../../eq';

export interface NativeFilter {
  type: BiquadFilterType;
  frequency: number;
  Q: number;
  gain: number;
  active: boolean;
}

export interface NativeStrip {
  model: string;
  eqOn: boolean;
  filters: NativeFilter[];
  comp: { on: boolean; preEq: boolean; threshold: number; ratio: number; attack: number; release: number; makeup: number };
}

export function nativeStrip(eq: ChannelEq, comp: ChannelComp): NativeStrip {
  return {
    model: eq.model,
    eqOn: eq.on,
    filters: eqFilters(eq).map((f) => ({ type: f.type, frequency: f.frequency, Q: f.Q, gain: f.gain, active: filterActive(eq, f) })),
    comp: { on: comp.on, preEq: comp.preEq, threshold: comp.threshold, ratio: comp.ratio, attack: comp.attack, release: comp.release, makeup: comp.makeup },
  };
}
