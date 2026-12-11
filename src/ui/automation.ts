// Automation in der Oberfläche: Menüs für Track View und Automationsmodus, Zeichnen der Linie.
import type { App } from '../app';
import {
  AUTO_MODES,
  AUTO_PARAMS,
  AUTO_PARAM_LABEL,
  type AutoMode,
  type AutoParam,
  type AutoPoint,
  clearRange,
  formatAuto,
  fromNorm,
  toNorm,
  valueAt,
} from '../automation';
import { type MenuItem, popupMenu } from './menu';

/** Kurzname für die Track-View-Taste im Spurkopf */
export const VIEW_SHORT: Record<AutoParam | 'clips', string> = { clips: 'WAVE', volume: 'VOL', pan: 'PAN', mute: 'MUTE', sendA: 'SND A', sendB: 'SND B' };

/** Abstand der Linie zum oberen/unteren Spurrand in px */
export const LANE_PAD = 8;

/** Automationsmodus wählen (Spurkopf und Kanalzug). */
export async function chooseMode(app: App, anchor: HTMLElement, trackId: string): Promise<void> {
  const t = app.track(trackId);
  if (!t) return;
  const hint: Record<AutoMode, string> = {
    off: 'OFF · Linie aus',
    read: 'READ · abspielen',
    touch: 'TOUCH · schreiben beim Anfassen',
    latch: 'LATCH · schreiben bis Stop',
    write: 'WRITE · ganzer Durchlauf',
  };
  const mode = await popupMenu(
    anchor,
    AUTO_MODES.map((m) => ({ label: hint[m], value: m, checked: t.auto.mode === m, cls: `auto-${m}` })),
    `${t.name} · AUTOMATION`,
  );
  if (mode) app.setAutoMode(trackId, mode);
}

type ViewChoice = AutoParam | 'clips' | 'clearLoop' | 'clearAll';

/** Track View wählen: Clips oder eine Automationslinie; dazu Linie löschen. */
export async function chooseView(app: App, anchor: HTMLElement, trackId: string): Promise<void> {
  const t = app.track(trackId);
  if (!t) return;
  const cur = app.ui.autoView[trackId];
  const items: MenuItem<ViewChoice>[] = [
    { label: t.kind === 'folder' ? 'Übersicht' : 'Clips (Wellenform)', value: 'clips' as ViewChoice, checked: !cur },
    ...AUTO_PARAMS.map((p) => ({
      label: `${AUTO_PARAM_LABEL[p]}${t.auto[p].length ? ' ●' : ''}`,
      value: p,
      checked: cur === p,
    })),
  ];
  if (cur) {
    const loop = app.project.loop;
    items.push(
      { label: 'Linie im Loop-Bereich löschen', value: 'clearLoop', checked: false, sep: true, disabled: !loop || !t.auto[cur].length },
      { label: `${AUTO_PARAM_LABEL[cur]}-Linie ganz löschen`, value: 'clearAll', checked: false, disabled: !t.auto[cur].length },
    );
  }
  const v = await popupMenu(anchor, items, `${t.name} · TRACK VIEW`);
  if (!v) return;
  if (v === 'clearAll' && cur) app.clearAutomation(trackId, cur);
  else if (v === 'clearLoop' && cur && app.project.loop) {
    t.auto[cur] = clearRange(t.auto[cur], app.project.loop.start, app.project.loop.end);
    app.changed(true);
  } else if (v === 'clips') {
    delete app.ui.autoView[trackId];
    app.emit(true);
  } else if (v !== 'clearAll' && v !== 'clearLoop') {
    app.ui.autoView[trackId] = v;
    app.emit(true);
  }
}

/** y-Position (px, innerhalb der Spur) eines Werts */
export function laneY(param: AutoParam, v: number, h: number): number {
  return LANE_PAD + (1 - toNorm(param, v)) * (h - 2 * LANE_PAD);
}

/** Wert zu einer y-Position */
export function laneValue(param: AutoParam, y: number, h: number): number {
  return fromNorm(param, 1 - (y - LANE_PAD) / Math.max(1, h - 2 * LANE_PAD));
}

export interface LaneDraw {
  lane: readonly AutoPoint[];
  param: AutoParam;
  mode: AutoMode;
  /** Wert ohne Automation (leere Linie) */
  fallback: number;
  px: number;
  /** Timeline-Zeit am linken Rand */
  t0: number;
  color: string;
  /** Laufende Schreibfahrt (rot darüber) */
  writing: readonly AutoPoint[] | null;
  /** Gerade gezogener Punkt (hervorgehoben, mit Wert) */
  active: number | null;
}

/** Zeichnet eine Automationslinie im Stil von Pro Tools: Linie mit Breakpoints, Fläche darunter. */
export function drawLane(cv: HTMLCanvasElement, w: number, h: number, d: LaneDraw): void {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const W = Math.max(1, Math.round(w * dpr)), H = Math.max(1, Math.round(h * dpr));
  if (cv.width !== W) cv.width = W;
  if (cv.height !== H) cv.height = H;
  cv.style.width = `${w}px`;
  cv.style.height = `${h}px`;
  const g = cv.getContext('2d')!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  const { lane, param, px, t0 } = d;
  const X = (t: number) => (t - t0) * px;
  const Y = (v: number) => laneY(param, v, h);
  const off = d.mode === 'off';

  // Hilfslinien: 0 dB, Pan-Mitte
  const send = param === 'sendA' || param === 'sendB';
  g.fillStyle = 'rgba(0,0,0,0.18)';
  if (param === 'volume' || param === 'pan' || send) g.fillRect(0, Math.round(Y(0)), w, 1);
  // Skala am rechten Rand (links steht der Clipname)
  g.font = 'bold 9px Tahoma, Verdana, sans-serif';
  g.fillStyle = 'rgba(0,0,0,0.45)';
  g.textAlign = 'right';
  const [hi, lo] = param === 'pan' ? ['L', 'R'] : param === 'mute' ? ['AN', 'MUTE'] : send ? ['+6', 'OFF'] : ['+12', '-∞'];
  g.textBaseline = 'top';
  g.fillText(hi, w - 3, 1);
  g.textBaseline = 'bottom';
  g.fillText(lo, w - 3, h - 1);
  if (param === 'volume' || send) {
    g.textBaseline = 'top';
    g.fillText('0', w - 3, Y(0) + 1);
  }
  g.textAlign = 'left';

  // Linie als Punktfolge über den sichtbaren Bereich
  const t1 = t0 + w / px;
  const path: [number, number][] = [];
  if (!lane.length) {
    path.push([0, Y(d.fallback)], [w, Y(d.fallback)]);
  } else {
    let prev = valueAt(lane, t0, param, d.fallback);
    path.push([0, Y(prev)]);
    for (const p of lane) {
      if (p.t <= t0) continue;
      if (p.t > t1) break;
      if (param === 'mute') path.push([X(p.t), Y(prev)]);
      path.push([X(p.t), Y(p.v)]);
      prev = p.v;
    }
    const end = valueAt(lane, t1, param, d.fallback);
    if (param === 'mute') path.push([w, Y(prev)]);
    else path.push([w, Y(end)]);
  }
  // Fläche darunter in der Spurfarbe
  if (lane.length && !off) {
    g.beginPath();
    g.moveTo(path[0][0], h);
    for (const [x, y] of path) g.lineTo(x, y);
    g.lineTo(w, h);
    g.closePath();
    g.fillStyle = hexAlpha(d.color, 0.28);
    g.fill();
  }
  g.beginPath();
  path.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
  g.lineWidth = 2;
  g.strokeStyle = off || !lane.length ? 'rgba(230,236,242,0.4)' : '#eef3f8';
  g.setLineDash(off || !lane.length ? [5, 4] : []);
  g.stroke();
  g.setLineDash([]);

  // Breakpoints
  lane.forEach((p, i) => {
    if (p.t < t0 - 1 / px * 6 || p.t > t1 + 6 / px) return;
    const x = X(p.t), y = Y(p.v);
    const big = i === d.active;
    const s = big ? 10 : 7;
    g.fillStyle = big ? '#f3d23b' : off ? '#bbb' : '#fff';
    g.strokeStyle = '#111';
    g.lineWidth = 1.5;
    g.fillRect(x - s / 2, y - s / 2, s, s);
    g.strokeRect(x - s / 2, y - s / 2, s, s);
    if (big) {
      const label = formatAuto(param, p.v);
      g.font = 'bold 11px Tahoma, Verdana, sans-serif';
      const tw = g.measureText(label).width + 8;
      const lx = Math.min(w - tw - 2, Math.max(2, x + 10));
      const ly = y > h / 2 ? Math.max(1, y - 22) : Math.min(h - 18, y + 6);
      g.fillStyle = 'rgba(20,20,20,0.85)';
      g.fillRect(lx, ly, tw, 16);
      g.fillStyle = '#f3d23b';
      g.textBaseline = 'middle';
      g.fillText(label, lx + 4, ly + 8.5);
    }
  });

  // Laufende Schreibfahrt in Rot
  if (d.writing && d.writing.length) {
    g.beginPath();
    let prev: number | null = null;
    d.writing.forEach((p, i) => {
      const x = X(p.t), y = Y(p.v);
      if (i === 0) g.moveTo(x, y);
      else {
        if (param === 'mute' && prev !== null) g.lineTo(x, prev);
        g.lineTo(x, y);
      }
      prev = y;
    });
    g.lineWidth = 2.5;
    g.strokeStyle = '#d0241b';
    g.stroke();
  }
}

function hexAlpha(hex: string, a: number): string {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) return `rgba(0,0,0,${a})`;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

