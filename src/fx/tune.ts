// PITCH TUNE: automatische Tonhöhenkorrektur für Gesang und Rap. KEY und SCALE legen die
// erlaubten Töne fest (CHROM = alle zwölf, dann ist die Tonart egal). RETUNE ist die Zeit, in der
// die Stimme auf die Zielnote gezogen wird: 0 ms = harter Roboter-Effekt mit Tonsprüngen,
// 20–80 ms = deutlich gerade, 150–400 ms = dezent und natürlich, Vibrato bleibt.
// Das Meter zeigt die Zielnote und wie viele Cent gerade korrigiert werden.
// DSP: audio/tunedsp.ts (PitchTuneDsp), läuft im DSP-Worklet.
import { TUNE_KEYS, TUNE_LATENCY, TUNE_SCALES } from '../audio/tunedsp';
import type { FxDef } from './types';
import { WorkletFx } from './workletfx';

export const TUNE: FxDef = {
  type: 'tune',
  name: 'PITCH TUNE',
  short: 'TUNE',
  description: 'Tonhöhenkorrektur für Gesang und Rap: Tonart, Skala, von dezent bis Roboter',
  category: 'color',
  plate: '#1f2a24',
  ink: '#e8f2e4',
  wide: true,
  meter: 'tune',
  skin: 'tune',
  params: [
    { id: 'speed', label: 'RETUNE', min: 0, max: 400, def: 20, step: 1, unit: 'ms', color: '#d8d6cc', big: true, ends: ['ROBOT', 'NATUR'] },
    { id: 'key', label: 'KEY', min: 0, max: 11, def: 0, options: TUNE_KEYS },
    { id: 'scale', label: 'SCALE', min: 0, max: TUNE_SCALES.length - 1, def: 0, options: TUNE_SCALES },
  ],
  latency: () => TUNE_LATENCY,
  create: (ctx) => new WorkletFx(ctx, 'fx-tune', 2, 'last'),
};
