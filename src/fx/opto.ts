// OPTO: Opto-Kompressor im Stil der klassischen Röhren-Leveler mit Lichtzelle. Nur zwei Regler:
// PEAK REDUCTION (wie stark) und GAIN (Ausgang), dazu COMP/LIMIT. Ansprechen und Freigabe macht
// die Zelle selbst, programmabhängig: kurze Spitzen lässt sie schnell los, lange Kompression
// träge. Weich und musikalisch für Gesang und Bass. DSP: audio/fxdsp.ts (OptoDsp).
import type { FxDef } from './types';
import { WorkletFx } from './workletfx';

export const OPTO: FxDef = {
  type: 'opto',
  name: 'OPTO LEVELER',
  short: 'OPTO',
  description: 'Opto-Kompressor: weich und programmabhängig, für Gesang und Bass',
  category: 'dyn',
  plate: '#b4b6b3',
  ink: '#1d1e1f',
  wide: true,
  meter: 'vu',
  skin: 'opto',
  params: [
    { id: 'gain', label: 'GAIN', min: -10, max: 30, def: 6, step: 0.1, unit: 'dB', color: '#1a1a1a', big: true },
    { id: 'peak', label: 'PEAK RED.', min: 0, max: 100, def: 40, step: 0.5, color: '#1a1a1a', big: true },
    { id: 'mode', label: 'MODE', min: 0, max: 1, def: 0, options: ['COMPRESS', 'LIMIT'] },
  ],
  create: (ctx) => new WorkletFx(ctx, 'fx-opto'),
};
