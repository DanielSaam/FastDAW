// DENOISER: entfernt gleichmäßiges Hintergrundrauschen (Mikro, Vorverstärker, Lüfter, Raum), gedacht
// für leise, nah gesungene Stimmen. Am besten: LEARN drücken, eine Stelle abspielen, an der nur das
// Rauschen zu hören ist (Pause vor dem Einsatz), LEARN wieder drücken. Das Rauschbild wird mit dem
// Modul gespeichert. Ohne gelerntes Bild (NOISE AUTO) schätzt das Modul das Rauschen selbst.
//
// REDUCTION = wie weit das Rauschen höchstens abgesenkt wird (lieber 10–20 dB als alles: der leise
// Rest klingt natürlicher als "Vakuum"). THRESHOLD = ab wann etwas als Rauschen gilt (höher = mehr
// wird entfernt, aber leise Atmer und Hauchen leiden). SMOOTH glättet gegen zwitschernde Reste.
// LISTEN NOISE spielt ab, was entfernt wird: Dort sollte keine Stimme zu hören sein.
// DSP: audio/denoisedsp.ts (DenoiseDsp), läuft im DSP-Worklet.
import { DENOISE_LATENCY, DN_BANDS, profileKey } from '../audio/denoisedsp';
import type { FxDef, FxParamDef } from './types';
import { WorkletFx } from './workletfx';

const profileParams: FxParamDef[] = Array.from({ length: DN_BANDS }, (_, k) => ({
  id: profileKey(k),
  label: '',
  min: -150,
  max: 50,
  def: -120,
  step: 0.1,
  hidden: true,
}));

export const DENOISE: FxDef = {
  type: 'denoise',
  name: 'DENOISER',
  short: 'DENOISE',
  description: 'Rauschentfernung: lernt das Rauschen aus einer Pause und nimmt es aus der Stimme',
  category: 'dyn',
  plate: '#30343a',
  ink: '#e9eef2',
  wide: true,
  meter: 'denoise',
  skin: 'denoise',
  params: [
    { id: 'reduce', label: 'REDUCTION', min: 0, max: 40, def: 15, step: 0.5, unit: 'dBr', color: '#d8d6cc', big: true },
    { id: 'thresh', label: 'THRESHOLD', min: -10, max: 15, def: 0, step: 0.5, unit: 'dB', color: '#c8302a' },
    { id: 'smooth', label: 'SMOOTH', min: 0, max: 100, def: 50, step: 1, unit: '%', color: '#2b2d31' },
    { id: 'mode', label: 'NOISE', min: 0, max: 1, def: 0, options: ['AUTO', 'PROFIL'] },
    { id: 'listen', label: 'LISTEN', min: 0, max: 1, def: 0, options: ['OUT', 'NOISE'] },
    { id: 'learn', label: 'LEARN', min: 0, max: 1, def: 0, hidden: true, transient: true },
    { id: 'prof', label: '', min: 0, max: 1, def: 0, hidden: true },
    ...profileParams,
  ],
  latency: () => DENOISE_LATENCY,
  create: (ctx) => new WorkletFx(ctx, 'fx-denoise'),
};
