// Platzhalter-Modul für fremde Plugins (VST3/CLAP). Gerechnet werden sie nur in der nativen
// Engine der Desktop-App; im Browser und beim Export über Web Audio reicht das Modul das Signal
// unverändert durch. Name, Hersteller und Zustand stehen in FxUnit.plugin.
import type { FxDef, FxUnit } from './types';

export const PLUGIN: FxDef = {
  type: 'plugin',
  name: 'PLUGIN',
  short: 'PLUG',
  description: 'VST3- oder CLAP-Plugin (nur Desktop-App)',
  category: 'plugin',
  plate: '#23262b',
  ink: '#d8dde4',
  params: [],
  create(ctx) {
    const node = ctx.createGain();
    return { input: node, output: node, apply() {} };
  },
};

/** Anzeigename eines Moduls: bei Plugins der Name des Plugins */
export function pluginName(u: FxUnit): string | undefined {
  return u.type === 'plugin' ? u.plugin?.name : undefined;
}
