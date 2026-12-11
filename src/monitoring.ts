// Mithören über den Kanalzug: die scharfe Spur hört ihren Eingang durch EQ, Kompressor, FX-Rack,
// Sends und Fader. Einstellung gilt für das Gerät (Kopfhörer, Direct Monitoring am Interface), nicht
// für die Session, darum in localStorage.
import type { Project } from './model';
import type { Range } from './timeline';

/**
 * off: aus (z. B. Direct Monitoring am Interface).
 * auto: Auto Input wie in Pro Tools: im Stillstand und während der Aufnahme (im Punch-Bereich) der
 *   Eingang, beim reinen Abspielen die Clips der Spur.
 * input: immer der Eingang, die scharfe Spur spielt keine Clips.
 */
export type MonitorMode = 'off' | 'auto' | 'input';

export const MONITOR_MODES: readonly MonitorMode[] = ['off', 'auto', 'input'];

export const MONITOR_LABEL: Record<MonitorMode, string> = { off: 'AUS', auto: 'AUTO', input: 'IMMER' };

/** Wie die native Engine den Modus kennt (MON_OFF, MON_AUTO, MON_INPUT in mix.rs) */
export const MONITOR_CODE: Record<MonitorMode, number> = { off: 0, auto: 1, input: 2 };

const KEY = 'fastdaw.monitor';
/** Zuletzt eingeschalteter Modus, für den Schnellschalter */
const LAST_KEY = 'fastdaw.monitorLast';

function isMode(v: unknown): v is MonitorMode {
  return typeof v === 'string' && (MONITOR_MODES as readonly string[]).includes(v);
}

export function loadMonitorMode(): MonitorMode {
  try {
    const v = localStorage.getItem(KEY);
    return isMode(v) ? v : 'off';
  } catch {
    return 'off';
  }
}

export function saveMonitorMode(m: MonitorMode): void {
  try {
    localStorage.setItem(KEY, m);
    if (m !== 'off') localStorage.setItem(LAST_KEY, m);
  } catch {
    /* privater Modus */
  }
}

/** Schnellschalter: aus ↔ zuletzt benutzter Modus (anfangs Auto) */
export function toggledMode(m: MonitorMode): MonitorMode {
  if (m !== 'off') return 'off';
  try {
    const last = localStorage.getItem(LAST_KEY);
    return isMode(last) && last !== 'off' ? last : 'auto';
  } catch {
    return 'auto';
  }
}

/** Kennzeichen im Eingangsfeld des Kanalzugs (leer, wenn aus) */
export function monitorTag(m: MonitorMode): string {
  return m === 'off' ? '' : `<b class="io-mon io-mon-${m}">${m === 'auto' ? 'MON AUTO' : 'MON'}</b>`;
}

/**
 * Bereich der Zeitleiste, in dem bei einer Aufnahme Auto Input den Eingang hören lässt: ab dem
 * Aufnahmestart (ohne Vorlauf) bis zum Ende von Loop- bzw. Punch-Bereich, sonst bis zum Stopp.
 */
export function recordWindow(p: Project, from: number, loop: Range | null): Range {
  const end = loop ? loop.end : p.punch && p.loop ? p.loop.end : Infinity;
  return { start: from, end };
}

/**
 * Hört die scharfe Spur gerade den Eingang? pos = hörbare Position, window = Aufnahmebereich
 * (null ohne Aufnahme). Wie OutState::process in der nativen Engine.
 */
export function inputLive(mode: MonitorMode, playing: boolean, pos: number, window: Range | null): boolean {
  if (mode === 'input') return true;
  if (mode === 'off') return false;
  if (!playing) return true;
  return window !== null && pos >= window.start && pos < window.end;
}
