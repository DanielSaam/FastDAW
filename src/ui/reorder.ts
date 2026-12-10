// Spuren per Ziehen umsortieren: im Edit-Fenster am Griff des Spurkopfs (senkrecht), im Mixer
// nach langem Drücken auf den Scribble-Strip (waagerecht). Eine Linie zeigt, wo die Spur landet;
// leuchtet ein Ordner auf, kommt sie hinein. Am Rand scrollt die Liste mit.
import type { App } from '../app';
import { type TrackDrop, canDrop, dropAt, dropProblem } from '../order';
import type { Track } from '../model';
import { trace } from './touchlog';

export interface ReorderOptions {
  app: App;
  trackId: string;
  /** 'y' = Spuren untereinander (Edit), 'x' = Kanalzüge nebeneinander (Mixer) */
  axis: 'x' | 'y';
  /** Was gerade angezeigt wird, in Reihenfolge, mit dem Element der Zeile bzw. des Kanalzugs */
  items: () => { track: Track; el: HTMLElement }[];
  /** Scrollt am Rand mit */
  scroller: HTMLElement;
  /** Ab dieser Fingerstrecke (px) beginnt das Ziehen; 0 = sofort (nach langem Drücken) */
  slop?: number;
  /** Aufgerufen, sobald das Ziehen wirklich beginnt bzw. endet (moved = Spur wurde verschoben) */
  onStart?: () => void;
  onEnd?: (moved: boolean) => void;
}

/** Rand (px), an dem die Liste beim Ziehen mitscrollt */
const EDGE = 44;

export function startReorder(e: PointerEvent, o: ReorderOptions): void {
  const { app, axis, scroller } = o;
  const t = app.track(o.trackId);
  trace(`startReorder ${t?.name ?? o.trackId} slop=${o.slop ?? 6}`);
  if (!t) return;
  const pid = e.pointerId;
  const x0 = e.clientX, y0 = e.clientY;
  let x = x0, y = y0;
  let active = false;
  let drop: TrackDrop | null = null;
  let ok = false;
  let raf = 0;
  const slop = o.slop ?? 6;
  const ghost = document.createElement('div');
  ghost.className = 'reorder-ghost' + (t.kind === 'folder' ? ' folder' : '');
  ghost.style.setProperty('--c', t.color);
  ghost.textContent = t.name;
  const line = document.createElement('div');
  line.className = `reorder-line reorder-${axis}`;
  let into: HTMLElement | null = null;
  let src: HTMLElement | null = null;

  const begin = () => {
    trace(`reorder begin ${t.name} (${axis}, ${e.pointerType})`);
    active = true;
    document.body.append(ghost, line);
    src = o.items().find((it) => it.track.id === t.id)?.el ?? null;
    src?.classList.add('reorder-src');
    document.body.classList.add('reordering');
    o.onStart?.();
    tick();
  };

  const place = () => {
    ghost.style.transform = `translate(${x}px, ${y}px)`;
    const items = o.items();
    const coord = axis === 'y' ? y : x;
    // Position in Zeilen: 2,5 = Mitte der dritten Zeile
    let pos = items.length;
    for (let i = 0; i < items.length; i++) {
      const r = items[i].el.getBoundingClientRect();
      const a = axis === 'y' ? r.top : r.left;
      const len = axis === 'y' ? r.height : r.width;
      if (coord < a + len) {
        pos = i + Math.max(0, (coord - a) / Math.max(1, len));
        break;
      }
    }
    drop = dropAt(items.map((it) => it.track), pos);
    ok = canDrop(app.project.tracks, t.id, drop);
    into?.classList.remove('drop-into');
    into = null;
    line.hidden = true;
    // Rot nur, wenn es wirklich nicht geht (an der eigenen Stelle loslassen ist kein Fehler)
    ghost.classList.toggle('bad', !!dropProblem(app.project.tracks, t.id, drop));
    if (!ok) return;
    const d = drop;
    if (d.kind === 'inside') {
      into = items.find((it) => it.track.id === d.id)?.el ?? null;
      into?.classList.add('drop-into');
      return;
    }
    // Linie an der Kante vor der Zielspur bzw. hinter der letzten
    const target = d.kind === 'before' ? items.find((it) => it.track.id === d.id) : items[items.length - 1];
    if (!target) return;
    const r = target.el.getBoundingClientRect();
    const sr = scroller.getBoundingClientRect();
    line.hidden = false;
    if (axis === 'y') {
      const at = d.kind === 'before' ? r.top : r.bottom;
      line.style.cssText = `top:${at - 2}px;left:${sr.left}px;width:${sr.width}px`;
    } else {
      const at = d.kind === 'before' ? r.left : r.right;
      line.style.cssText = `left:${at - 2}px;top:${r.top}px;height:${r.height}px`;
    }
  };

  // Am Rand mitscrollen, solange der Finger dort steht
  const tick = () => {
    if (!active) return;
    const r = scroller.getBoundingClientRect();
    const c = axis === 'y' ? y : x;
    const lo = axis === 'y' ? r.top : r.left;
    const hi = axis === 'y' ? r.bottom : r.right;
    const v = c < lo + EDGE ? -(lo + EDGE - c) / 3 : c > hi - EDGE ? (c - (hi - EDGE)) / 3 : 0;
    if (v) {
      if (axis === 'y') scroller.scrollTop += v;
      else scroller.scrollLeft += v;
    }
    place();
    raf = requestAnimationFrame(tick);
  };

  // Android bricht den Pointer-Strom gern ab (pointercancel), etwa wenn nach langem Drücken die
  // Textauswahl oder ein Kontextmenü anläuft. Die Touch-Events desselben Fingers laufen dann aber
  // weiter. Bei Touch folgt das Ziehen deshalb dem Finger über Touch-Events und endet erst mit
  // touchend/touchcancel; ein zweiter Finger (eigene Kennung) bleibt außen vor.
  const touch = e.pointerType === 'touch';
  let tid: number | null = null;
  const follow = (cx: number, cy: number) => {
    x = cx;
    y = cy;
    if (!active && Math.hypot(x - x0, y - y0) >= slop) begin();
  };
  const move = (ev: PointerEvent) => {
    if (ev.pointerId !== pid) return;
    follow(ev.clientX, ev.clientY);
    if (active) ev.preventDefault();
  };
  /** Der ziehende Finger: beim ersten Mal der, der am nächsten an der letzten Position liegt */
  const ownTouch = (list: TouchList): Touch | null => {
    let best: Touch | null = null;
    let bestD = Infinity;
    for (const tc of Array.from(list)) {
      if (tid !== null) {
        if (tc.identifier === tid) return tc;
        continue;
      }
      const d = Math.hypot(tc.clientX - x, tc.clientY - y);
      if (d < bestD) {
        best = tc;
        bestD = d;
      }
    }
    if (best && bestD < 60) tid = best.identifier;
    return tid === null ? null : best;
  };
  // Touch: einmal gestartet darf der Browser nicht mehr selbst scrollen
  const touchMove = (ev: TouchEvent) => {
    if (touch) {
      const tc = ownTouch(ev.touches);
      if (tc) follow(tc.clientX, tc.clientY);
    }
    if (active && ev.cancelable) ev.preventDefault();
  };
  const touchEnd = (ev: TouchEvent) => {
    trace(`reorder ${ev.type} tid=${tid}`);
    const gone = tid === null ? ev.touches.length === 0 : Array.from(ev.changedTouches).some((tc) => tc.identifier === tid);
    if (gone) finish(ev.type === 'touchend');
  };
  const end = (ev: PointerEvent) => {
    if (ev.pointerId !== pid) return;
    trace(`reorder ${ev.type}`);
    // Abgebrochener Touch-Pointer: weiter dem Finger folgen (siehe oben)
    if (touch && ev.type === 'pointercancel') return;
    finish(ev.type === 'pointerup');
  };
  let done = false;
  const finish = (commit: boolean) => {
    if (done) return;
    done = true;
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', end);
    window.removeEventListener('pointercancel', end);
    window.removeEventListener('touchmove', touchMove);
    window.removeEventListener('touchend', touchEnd);
    window.removeEventListener('touchcancel', touchEnd);
    cancelAnimationFrame(raf);
    ghost.remove();
    line.remove();
    into?.classList.remove('drop-into');
    src?.classList.remove('reorder-src');
    document.body.classList.remove('reordering');
    let moved = false;
    trace(`reorder end commit=${commit ? 1 : 0} active=${active ? 1 : 0} drop=${drop ? JSON.stringify(drop) : '-'}`);
    // Geht es nicht, nennt moveTrack den Grund in der Statuszeile
    if (active && commit && drop) moved = app.moveTrack(t.id, drop);
    if (active) trace(`moveTrack → ${moved}`);
    if (active) o.onEnd?.(moved);
    active = false;
  };
  window.addEventListener('pointermove', move, { passive: false });
  window.addEventListener('pointerup', end);
  window.addEventListener('pointercancel', end);
  window.addEventListener('touchmove', touchMove, { passive: false });
  if (touch) {
    window.addEventListener('touchend', touchEnd);
    window.addEventListener('touchcancel', touchEnd);
  }
  if (slop === 0) begin();
}
