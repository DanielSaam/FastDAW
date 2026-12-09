// NOISE GATE: schließt zwischen den Schlägen (Drums) oder in Pausen (Mikros). Öffnet über THRESH,
// hält HOLD lang offen und schließt mit RELEASE um RANGE dB (80 = ganz zu). KEY HPF filtert den
// Schlüssel, damit z. B. die Bassdrum das Snare-Gate nicht öffnet. Zwischen Öffnen und Schließen
// liegen 4 dB, damit es an der Schwelle nicht flattert. DSP: audio/fxdsp.ts (GateDsp).
import type { FxDef } from './types';
import { WorkletFx } from './workletfx';

export const GATE: FxDef = {
  type: 'gate',
  name: 'NOISE GATE',
  short: 'GATE',
  description: 'Noise Gate: schließt in Pausen, für Drums und Mikros, mit Key-Filter',
  category: 'dyn',
  plate: '#24313b',
  ink: '#e6ecef',
  wide: true,
  meter: 'gate',
  skin: 'gate',
  params: [
    { id: 'thresh', label: 'THRESH', min: -80, max: 0, def: -40, step: 0.5, unit: 'dB', color: '#c8302a' },
    { id: 'range', label: 'RANGE', min: 0, max: 80, def: 40, step: 1, unit: 'dBr', color: '#d9d9d4' },
    { id: 'key', label: 'KEY HPF', min: 20, max: 4000, def: 20, log: true, step: 1, unit: 'Hz', color: '#45484d' },
    { id: 'attack', label: 'ATTACK', min: 0.1, max: 50, def: 0.5, log: true, step: 0.1, unit: 'ms', color: '#2b2d31' },
    { id: 'hold', label: 'HOLD', min: 0, max: 500, def: 50, step: 1, unit: 'ms', color: '#2b2d31' },
    { id: 'release', label: 'RELEASE', min: 5, max: 2000, def: 150, log: true, step: 1, unit: 'ms', color: '#2b2d31' },
  ],
  create: (ctx) => new WorkletFx(ctx, 'fx-gate'),
};
