// FET: schneller FET-Kompressor/Limiter im Stil der klassischen Studio-Limiter mit Ratio-Tasten.
// INPUT fährt das Signal in die feste Schwelle, OUTPUT holt den Pegel zurück. ATTACK und RELEASE
// laufen wie am Original von 1 (langsam) bis 7 (schnell). ALL = alle Ratio-Tasten gedrückt:
// aggressive, verzerrte Verdichtung für Drums und Raummikros. MIX für Parallel-Kompression.
// DSP: audio/fxdsp.ts (FetDsp).
import type { FxDef } from './types';
import { WorkletFx } from './workletfx';

export const FET: FxDef = {
  type: 'fet',
  name: 'FET LIMITER',
  short: 'FET',
  description: 'FET-Kompressor: blitzschnell und aggressiv, mit Ratio-Tasten und ALL-Modus',
  category: 'dyn',
  plate: '#1d1e20',
  ink: '#e9e6dc',
  wide: true,
  meter: 'vu',
  skin: 'fet',
  params: [
    { id: 'input', label: 'INPUT', min: -20, max: 30, def: 0, step: 0.1, unit: 'dB', color: '#c9ccd0', big: true },
    { id: 'output', label: 'OUTPUT', min: -30, max: 20, def: 0, step: 0.1, unit: 'dB', color: '#c9ccd0', big: true },
    { id: 'attack', label: 'ATTACK', min: 1, max: 7, def: 4, step: 0.1, color: '#2a2b2e' },
    { id: 'release', label: 'RELEASE', min: 1, max: 7, def: 4, step: 0.1, color: '#2a2b2e' },
    { id: 'mix', label: 'MIX', min: 0, max: 100, def: 100, step: 1, unit: '%', color: '#2a2b2e', ends: ['DRY', 'WET'] },
    { id: 'ratio', label: 'RATIO', min: 0, max: 4, def: 0, options: ['4', '8', '12', '20', 'ALL'] },
  ],
  create: (ctx) => new WorkletFx(ctx, 'fx-fet'),
};
