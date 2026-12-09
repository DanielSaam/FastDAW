// DE-ESSER: senkt Zischlaute ab. Der Sidechain hört nur die Höhen ab FREQ; über THRESH wird
// abgesenkt, höchstens um RANGE. SPLIT bearbeitet nur das Höhenband, WIDE das ganze Signal.
// LISTEN gibt das Sidechain-Band aus, damit man die Frequenz der S-Laute findet.
// DSP: audio/fxdsp.ts (DeEsserDsp).
import type { FxDef } from './types';
import { WorkletFx } from './workletfx';

export const DEESSER: FxDef = {
  type: 'deesser',
  name: 'DE-ESSER',
  short: 'DE-ESS',
  description: 'De-Esser: zähmt S- und Zischlaute im Gesang, mit LISTEN zum Suchen',
  category: 'dyn',
  plate: '#2e4756',
  ink: '#eef3f4',
  meter: 'leds',
  skin: 'deess',
  params: [
    { id: 'freq', label: 'FREQ', min: 2000, max: 12000, def: 6000, log: true, step: 10, unit: 'Hz', color: '#d9d9d4' },
    { id: 'thresh', label: 'THRESH', min: -50, max: 0, def: -28, step: 0.5, unit: 'dB', color: '#c8302a' },
    { id: 'range', label: 'RANGE', min: 0, max: 20, def: 8, step: 0.5, unit: 'dBr', color: '#2b2d31' },
    { id: 'mode', label: 'BAND', min: 0, max: 1, def: 0, options: ['SPLIT', 'WIDE'] },
    { id: 'listen', label: 'SIDECHAIN', min: 0, max: 1, def: 0, options: ['NORM', 'LISTEN'] },
  ],
  create: (ctx) => new WorkletFx(ctx, 'fx-deess'),
};
