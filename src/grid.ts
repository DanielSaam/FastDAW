// Raster (Grid) wie in Pro Tools: einstellbarer Notenwert, Einrasten und die Rasterlinien im
// Edit-Fenster. Reine Rechenlogik ohne DOM, damit sie sich testen lässt.

/** Notenwerte des Rasters; "T" = Triole. */
export const GRID_VALUES = ['1/1', '1/2', '1/4', '1/8', '1/16', '1/32', '1/2T', '1/4T', '1/8T', '1/16T'] as const;
export type GridValue = (typeof GRID_VALUES)[number];

export const DEFAULT_GRID: GridValue = '1/16';

export interface GridSpec {
  bpm: number;
  beatsPerBar: number;
  value: GridValue;
}

/** 0 = Taktstrich, 1 = Zählzeit, 2 = Unterteilung */
export type GridLevel = 0 | 1 | 2;

export interface GridLine {
  time: number;
  level: GridLevel;
}

const EPS = 1e-6;

export function normalizeGridValue(v: unknown): GridValue {
  return GRID_VALUES.includes(v as GridValue) ? (v as GridValue) : DEFAULT_GRID;
}

/** Länge eines Rasterschritts in Sekunden (eine Zählzeit = Viertelnote). */
export function gridStep(g: Pick<GridSpec, 'bpm' | 'value'>): number {
  const triplet = g.value.endsWith('T');
  const denom = Number(g.value.slice(2, triplet ? -1 : undefined));
  const quarter = 60 / g.bpm;
  return ((4 / denom) * quarter * (triplet ? 2 : 3)) / 3;
}

function barLen(g: GridSpec): number {
  return (60 / g.bpm) * g.beatsPerBar;
}

/**
 * Rasterpositionen innerhalb eines Takts. Das Raster beginnt mit jedem Takt neu, damit es auch
 * in ungeraden Taktarten (3/4 mit 1/2-Raster usw.) immer auf dem Taktstrich liegt.
 */
function stepsInBar(g: GridSpec): number {
  return Math.max(1, Math.ceil(barLen(g) / gridStep(g) - EPS));
}

/** Rastet t auf die nächste Rasterlinie ein. */
export function snapToGrid(t: number, g: GridSpec): number {
  const bar = barLen(g);
  const step = gridStep(g);
  const b = Math.floor(t / bar + EPS);
  const off = t - b * bar;
  const k = Math.floor(off / step + EPS);
  const lo = b * bar + k * step;
  const hi = Math.min((b + 1) * bar, lo + step);
  return Math.max(0, t - lo <= hi - t ? lo : hi);
}

/** Wichtigkeit einer Rasterlinie: Taktstrich, Zählzeit oder Unterteilung. */
function levelOf(offInBar: number, beat: number): GridLevel {
  if (offInBar < EPS) return 0;
  const r = offInBar / beat;
  return Math.abs(r - Math.round(r)) < 1e-4 ? 1 : 2;
}

/**
 * Rasterlinien zwischen from und to. Linien, die bei diesem Zoom (px pro Sekunde) enger als
 * minPx beieinander lägen, werden weggelassen: erst die Unterteilungen, dann die Zählzeiten,
 * zuletzt wird jeder n-te Takt gezeigt.
 */
export function gridLines(from: number, to: number, g: GridSpec, px: number, minPx = 6): GridLine[] {
  const bar = barLen(g);
  const beat = 60 / g.bpm;
  const step = gridStep(g);
  const showSub = step * px >= minPx;
  const showBeat = beat * px >= minPx && step <= beat + EPS;
  let every = 1;
  while (bar * every * px < minPx) every *= 2;
  const out: GridLine[] = [];
  const first = Math.max(0, Math.floor(from / bar));
  const last = Math.ceil(to / bar);
  const n = stepsInBar(g);
  for (let b = first; b <= last; b++) {
    const t0 = b * bar;
    if (b % every === 0 && t0 >= from - EPS && t0 <= to + EPS) out.push({ time: t0, level: 0 });
    if (!showSub && !showBeat) continue;
    for (let k = 1; k < n; k++) {
      const off = k * step;
      const t = t0 + off;
      if (t < from || t > to) continue;
      const level = levelOf(off, beat);
      if (level === 2 && !showSub) continue;
      if (level === 1 && !showBeat && !showSub) continue;
      out.push({ time: t, level });
    }
  }
  return out;
}

/** Position als Takt|Zählzeit|Ticks (960 pro Viertel, wie der Zähler oben). */
export function formatBBT(t: number, bpm: number, beatsPerBar: number): string {
  const abs = Math.max(0, t) / (60 / bpm) + EPS;
  const bar = Math.floor(abs / beatsPerBar) + 1;
  const beat = Math.floor(abs % beatsPerBar) + 1;
  const ticks = Math.floor((abs % 1) * 960);
  return `${bar}|${beat}|${String(ticks).padStart(3, '0')}`;
}
