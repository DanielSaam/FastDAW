import { beforeEach, describe, expect, it } from 'vitest';
import { inputLive, loadMonitorMode, recordWindow, saveMonitorMode, toggledMode } from '../src/monitoring';
import type { Project } from '../src/model';

function project(punch: boolean, loop: { start: number; end: number } | null): Project {
  return { punch, loop } as unknown as Project;
}

describe('Mithören', () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    };
  });

  it('Auto Input: Stillstand und Aufnahmebereich hören den Eingang, Abspielen die Spur', () => {
    const win = { start: 4, end: 8 };
    expect(inputLive('auto', false, 0, null)).toBe(true);
    expect(inputLive('auto', true, 5, null)).toBe(false);
    expect(inputLive('auto', true, 3.9, win)).toBe(false);
    expect(inputLive('auto', true, 4, win)).toBe(true);
    expect(inputLive('auto', true, 8, win)).toBe(false);
    expect(inputLive('input', true, 5, null)).toBe(true);
    expect(inputLive('off', false, 0, null)).toBe(false);
  });

  it('Aufnahmebereich: Loop, Punch oder bis zum Stopp', () => {
    expect(recordWindow(project(false, null), 2, null)).toEqual({ start: 2, end: Infinity });
    expect(recordWindow(project(true, { start: 2, end: 6 }), 2, null)).toEqual({ start: 2, end: 6 });
    expect(recordWindow(project(false, { start: 2, end: 6 }), 2, { start: 2, end: 5 })).toEqual({ start: 2, end: 5 });
  });

  it('Schnellschalter merkt sich den letzten Modus', () => {
    expect(loadMonitorMode()).toBe('off');
    expect(toggledMode('off')).toBe('auto');
    saveMonitorMode('input');
    saveMonitorMode('off');
    expect(loadMonitorMode()).toBe('off');
    expect(toggledMode('off')).toBe('input');
    expect(toggledMode('auto')).toBe('off');
  });
});
