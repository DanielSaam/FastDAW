import { describe, expect, it } from 'vitest';
import { MIX_VIEW_KEY, abbreviateName, defaultMixView, loadMixView, parseMixView, saveMixView, toggleSection } from '../src/mixview';

describe('Mixer-Ansicht', () => {
  it('liest gespeicherte Werte tolerant', () => {
    expect(parseMixView(null)).toEqual(defaultMixView());
    expect(parseMixView('kaputt{')).toEqual(defaultMixView());
    expect(parseMixView('{"narrow":true,"hidden":["sends","quatsch","eq"]}')).toEqual({ narrow: true, hidden: ['eq', 'sends'], one: false });
    expect(parseMixView('{"one":true}')).toEqual({ ...defaultMixView(), one: true });
    expect(parseMixView('{"narrow":"ja","hidden":"eq"}')).toEqual(defaultMixView());
  });

  it('speichert und lädt über den Storage', () => {
    const mem = new Map<string, string>();
    const storage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) };
    saveMixView({ narrow: true, hidden: ['meter'], one: true }, storage);
    expect(mem.has(MIX_VIEW_KEY)).toBe(true);
    expect(loadMixView(storage)).toEqual({ narrow: true, hidden: ['meter'], one: true });
    // Ein Storage, der wirft (privater Modus), bricht nichts
    const broken = { getItem: () => { throw new Error('x'); }, setItem: () => { throw new Error('x'); } };
    expect(loadMixView(broken)).toEqual(defaultMixView());
    expect(() => saveMixView(defaultMixView(), broken)).not.toThrow();
  });

  it('schaltet Sektionen um und hält die Reihenfolge', () => {
    let v = toggleSection(defaultMixView(), 'sends');
    v = toggleSection(v, 'meter');
    expect(v.hidden).toEqual(['meter', 'sends']);
    expect(toggleSection(v, 'meter').hidden).toEqual(['sends']);
  });
});

describe('Namen kürzen für Narrow Mix', () => {
  it('lässt kurze Namen stehen', () => {
    expect(abbreviateName('Kick', 6)).toBe('Kick');
    expect(abbreviateName('  Bass ', 6)).toBe('Bass');
  });

  it('wirft erst Leerzeichen, dann Vokale von hinten raus', () => {
    expect(abbreviateName('Audio 1', 6)).toBe('Audio1');
    expect(abbreviateName('Audio 12', 6)).toBe('Audi12');
    expect(abbreviateName('Lead Vocal', 6)).toBe('LedVcl');
    expect(abbreviateName('Lead Vocal', 5)).toBe('LdVcl');
    expect(abbreviateName('Gitarre links', 6).length).toBeLessThanOrEqual(6);
    expect(abbreviateName('Gitarre links', 6).startsWith('G')).toBe(true);
  });

  it('behält Ziffern am Ende', () => {
    expect(abbreviateName('Overhead 10', 6)).toMatch(/10$/);
    expect(abbreviateName('Background Vocals 3', 6)).toMatch(/^B.*3$/);
    expect(abbreviateName('1234567890', 4)).toBe('7890');
  });

  it('wird nie länger als erlaubt', () => {
    for (const n of ['Snare Top', 'Snare Bottom', 'Hi-Hat', 'Room Mics Stereo', 'ÄÖÜ äöü', 'A B C D E F G H']) {
      expect(abbreviateName(n, 6).length).toBeLessThanOrEqual(6);
    }
  });
});
