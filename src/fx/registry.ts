// FX-Registry und Rack-Logik (ohne Web Audio, damit testbar).
//
// Neuer Effekt: Datei mit einer FxDef anlegen (siehe tape.ts) und hier in FX_REGISTRY eintragen.
// Die Reihenfolge hier ist die Reihenfolge in der Auswahlliste.
import type { FxCategory, FxDef, FxParamDef, FxUnit, PluginRef } from './types';
import { TAPE } from './tape';
import { TUBE } from './tube';
import { PROGEQ } from './progeq';
import { REVERB } from './reverb';
import { ECHO } from './echo';
import { OPTO } from './opto';
import { FET } from './fet';
import { DEESSER } from './deesser';
import { CHORUS } from './chorus';
import { GATE } from './gate';
import { TUNE } from './tune';
import { DENOISE } from './denoise';
import { PLUGIN } from './plugin';

export type { FxCategory, FxDef, FxParamDef, FxUnit, PluginRef } from './types';

export const FX_REGISTRY: readonly FxDef[] = [OPTO, FET, DEESSER, GATE, DENOISE, TAPE, TUBE, PROGEQ, TUNE, CHORUS, REVERB, ECHO, PLUGIN];

/** Spalten der Auswahlliste, in dieser Reihenfolge */
export const FX_CATEGORIES: readonly { id: FxCategory; label: string }[] = [
  { id: 'dyn', label: 'DYNAMIK' },
  { id: 'color', label: 'EQ, SÄTTIGUNG & TUNE' },
  { id: 'space', label: 'MODULATION & RAUM' },
];

/** Effekte einer Spalte in Registry-Reihenfolge */
export function fxByCategory(cat: FxCategory): FxDef[] {
  return FX_REGISTRY.filter((d) => d.category === cat);
}

/** Plätze im Rack einer Spur */
export const MAX_FX = 6;

export function fxDef(type: string): FxDef | undefined {
  return FX_REGISTRY.find((d) => d.type === type);
}

function uid(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

export function defaultParams(def: FxDef): Record<string, number> {
  return Object.fromEntries(def.params.map((p) => [p.id, p.def]));
}

/** Neues Modul mit Grundstellung, eingeschaltet. params überschreibt einzelne Regler. */
export function createUnit(type: string, params: Record<string, number> = {}): FxUnit {
  const def = fxDef(type);
  if (!def) throw new Error(`Unbekannter Effekt: ${type}`);
  return { id: uid(), type, on: true, params: { ...defaultParams(def), ...params } };
}

/** Modul für ein fremdes Plugin (VST3/CLAP), eingeschaltet, ohne Zustand (Grundstellung des Plugins) */
export function createPluginUnit(ref: Omit<PluginRef, 'state'>): FxUnit {
  const { format, path, id, name, vendor } = ref;
  return { id: uid(), type: 'plugin', on: true, params: {}, plugin: { format, path, id, name, vendor } };
}

/** Kurzname eines Moduls für Listen (Plugins: ihr eigener Name) */
export function unitShort(u: FxUnit): string {
  if (u.type === 'plugin') return u.plugin?.name ?? 'PLUGIN';
  return fxDef(u.type)?.short ?? u.type;
}

/** Gespeicherten Plugin-Verweis prüfen; null, wenn unbrauchbar */
function normalizePlugin(raw: unknown): PluginRef | null {
  const x = (raw ?? {}) as Partial<PluginRef>;
  if (x.format !== 'vst3' && x.format !== 'clap') return null;
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  if (!str(x.path) || !str(x.id)) return null;
  const ref: PluginRef = { format: x.format, path: str(x.path), id: str(x.id), name: str(x.name) || 'Plugin', vendor: str(x.vendor) };
  if (typeof x.state === 'string' && x.state) ref.state = x.state;
  return ref;
}

/** Wert auf gültigen Bereich und Raster bringen */
export function clampParam(p: FxParamDef, v: number): number {
  let x = Math.min(p.max, Math.max(p.min, v));
  if (p.options) x = Math.round(x);
  else if (p.step) x = Math.round(x / p.step) * p.step;
  // Rundungsrauschen von step (0.1 * 3 = 0.30000000000000004) entfernen
  return Number(x.toFixed(6));
}

/**
 * Macht aus gespeicherten Daten (alte Sessions, Backups, neuere App-Versionen) ein gültiges
 * Rack: unbekannte Effekte fallen weg, fehlende Regler bekommen ihre Grundstellung.
 */
export function normalizeRack(raw: unknown): FxUnit[] {
  if (!Array.isArray(raw)) return [];
  const out: FxUnit[] = [];
  const ids = new Set<string>();
  for (const item of raw) {
    const x = (item ?? {}) as Partial<FxUnit>;
    const def = typeof x.type === 'string' ? fxDef(x.type) : undefined;
    if (!def) continue;
    let id = typeof x.id === 'string' && x.id ? x.id : uid();
    if (ids.has(id)) id = uid();
    ids.add(id);
    const params: Record<string, number> = {};
    const saved = (x.params ?? {}) as Record<string, unknown>;
    for (const p of def.params) {
      const v = saved[p.id];
      params[p.id] = p.transient ? p.def : clampParam(p, typeof v === 'number' && Number.isFinite(v) ? v : p.def);
    }
    if (def.type === 'plugin') {
      const plugin = normalizePlugin(x.plugin);
      if (!plugin) continue;
      out.push({ id, type: def.type, on: x.on !== false, params, plugin });
    } else out.push({ id, type: def.type, on: x.on !== false, params });
    if (out.length >= MAX_FX) break;
  }
  return out;
}

/** Modul um dir Plätze verschieben (Grenzen werden eingehalten). true, wenn sich etwas bewegt hat. */
export function moveUnit(rack: FxUnit[], id: string, dir: number): boolean {
  const i = rack.findIndex((u) => u.id === id);
  const j = Math.min(rack.length - 1, Math.max(0, i + dir));
  if (i < 0 || i === j) return false;
  const [u] = rack.splice(i, 1);
  rack.splice(j, 0, u);
  return true;
}

/** Wie viele Module einer Spur gerade rechnen */
export function activeUnits(rack: readonly FxUnit[]): number {
  return rack.filter((u) => u.on).length;
}

/** Ausklang eines Racks in s: Hall und Echo klingen nach, wenn die Spur schon zu Ende ist. */
export function rackTail(rack: readonly FxUnit[], bpm: number): number {
  let s = 0;
  for (const u of rack) if (u.on) s += fxDef(u.type)?.tail?.(u.params, bpm) ?? 0;
  return s;
}

// ---------- Knopf-Kennlinien und Beschriftung ----------

export function paramToNorm(p: FxParamDef, v: number): number {
  const n = p.log ? Math.log(v / p.min) / Math.log(p.max / p.min) : (v - p.min) / (p.max - p.min);
  return Math.min(1, Math.max(0, n));
}

export function paramFromNorm(p: FxParamDef, n: number): number {
  const c = Math.min(1, Math.max(0, n));
  return clampParam(p, p.log ? p.min * Math.pow(p.max / p.min, c) : p.min + c * (p.max - p.min));
}

export function formatParam(p: FxParamDef, v: number): string {
  if (p.options) return p.options[Math.round(v)] ?? '';
  switch (p.unit) {
    case 'dB':
      return `${v > 0 ? '+' : ''}${v.toFixed(1)} dB`;
    case '%':
      return `${Math.round(v)} %`;
    case 'ms':
      return v < 10 ? `${v.toFixed(1)} ms` : `${Math.round(v)} ms`;
    case 'dBr':
      // Absenkung/Bereich: ohne Vorzeichen
      return `${Math.round(v)} dB`;
    case 's':
      return `${v.toFixed(1)} s`;
    case 'Hz':
      if (v < 10) return `${v.toFixed(2)} Hz`;
      return v >= 1000 ? `${(v / 1000).toFixed(v >= 10000 ? 1 : 2)} kHz` : `${Math.round(v)} Hz`;
    default:
      return String(Math.round(v * 10) / 10);
  }
}
