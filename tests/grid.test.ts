import { describe, expect, it } from 'vitest';
import { formatBBT, gridLines, gridStep, normalizeGridValue, snapToGrid } from '../src/grid';
import { createProject, normalizeProject } from '../src/model';

const g = (value: Parameters<typeof gridStep>[0]['value'], bpm = 120, beatsPerBar = 4) => ({ bpm, beatsPerBar, value });

describe('gridStep', () => {
  it('rechnet Notenwerte bei 120 BPM in Sekunden um', () => {
    expect(gridStep(g('1/4'))).toBeCloseTo(0.5);
    expect(gridStep(g('1/16'))).toBeCloseTo(0.125);
    expect(gridStep(g('1/1'))).toBeCloseTo(2);
    expect(gridStep(g('1/8T'))).toBeCloseTo(0.5 / 3);
    expect(gridStep(g('1/4T'))).toBeCloseTo(1 / 3);
  });
});

describe('snapToGrid', () => {
  it('rastet auf die nächste 1/16 ein', () => {
    expect(snapToGrid(1.06, g('1/16'))).toBeCloseTo(1.0);
    expect(snapToGrid(1.07, g('1/16'))).toBeCloseTo(1.125);
  });
  it('rastet auf Triolen ein', () => {
    expect(snapToGrid(0.17, g('1/8T'))).toBeCloseTo(1 / 6);
    expect(snapToGrid(0.3, g('1/8T'))).toBeCloseTo(1 / 3);
  });
  it('beginnt das Raster in ungeraden Taktarten mit jedem Takt neu', () => {
    // 3/4 bei 60 BPM: Takt = 3 s, halbe Noten bei 0 und 2, nächster Takt bei 3
    expect(snapToGrid(2.6, g('1/2', 60, 3))).toBeCloseTo(3);
    expect(snapToGrid(2.4, g('1/2', 60, 3))).toBeCloseTo(2);
    expect(snapToGrid(3.9, g('1/2', 60, 3))).toBeCloseTo(3);
  });
  it('liefert nie negative Zeiten', () => {
    expect(snapToGrid(-0.4, g('1/4'))).toBe(0);
  });
});

describe('gridLines', () => {
  it('markiert Taktstriche, Zählzeiten und Unterteilungen', () => {
    const lines = gridLines(0, 2, g('1/8'), 200);
    expect(lines.map((l) => l.level)).toEqual([0, 2, 1, 2, 1, 2, 1, 2, 0]);
  });
  it('lässt zu dichte Unterteilungen beim Herauszoomen weg', () => {
    // 1/16 = 0,125 s, bei 20 px/s nur 2,5 px: nur Zählzeiten (10 px) und Taktstriche
    const lines = gridLines(0, 4, g('1/16'), 20);
    expect(lines.every((l) => l.level < 2)).toBe(true);
    expect(lines.filter((l) => l.level === 0)).toHaveLength(3);
  });
  it('dünnt Taktstriche weit herausgezoomt aus', () => {
    const lines = gridLines(0, 16, g('1/16'), 2);
    expect(lines.every((l) => l.level === 0)).toBe(true);
    expect(lines.map((l) => l.time)).toEqual([0, 4, 8, 12, 16]);
  });
});

describe('Rasterwert in der Session', () => {
  it('hat 1/16 als Standard und repariert ungültige Werte', () => {
    expect(createProject().gridValue).toBe('1/16');
    expect(normalizeGridValue('1/7')).toBe('1/16');
    const p = normalizeProject({ ...createProject(), gridValue: 'x' as never });
    expect(p.gridValue).toBe('1/16');
  });
});

describe('formatBBT', () => {
  it('zeigt Takt|Zählzeit|Ticks', () => {
    expect(formatBBT(0, 120, 4)).toBe('1|1|000');
    expect(formatBBT(2.25, 120, 4)).toBe('2|1|480');
  });
});
