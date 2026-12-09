// Spuren per Ziehen umsortieren: im Edit-Fenster am Griff des Spurkopfs (senkrecht), im Mixer
// nach langem Drücken auf den Scribble-Strip (waagerecht). Eine Linie zeigt, wo die Spur landet;
// leuchtet ein Ordner auf, kommt sie hinein. Am Rand scrollt die Liste mit.
import type { App } from '../app';
import { type TrackDrop, canDrop, dropAt, dropProblem } from '../order';
import type { Track } from '../model';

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

  const move = (ev: PointerEvent) => {
    if (ev.pointerId !== pid) return;
    x = ev.clientX;
    y = ev.clientY;
    if (!active && Math.hypot(x - x0, y - y0) >= slop) begin();
    if (active) ev.preventDefault();
  };
  // Touch: einmal gestartet darf der Browser nicht mehr selbst scrollen
  const touchMove = (ev: TouchEvent) => {
    if (active && ev.cancelable) ev.preventDefault();
  };
  const end = (ev: PointerEvent) => {
    if (ev.pointerId !== pid) return;
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', end);
    window.removeEventListener('pointercancel', end);
    window.removeEventListener('touchmove', touchMove);
    cancelAnimationFrame(raf);
    ghost.remove();
    line.remove();
    into?.classList.remove('drop-into');
    src?.classList.remove('reorder-src');
    document.body.classList.remove('reordering');
    let moved = false;
    // Geht es nicht, nennt moveTrack den Grund in der Statuszeile
    if (active && ev.type === 'pointerup' && drop) moved = app.moveTrack(t.id, drop);
    if (active) o.onEnd?.(moved);
    active = false;
  };
  window.addEventListener('pointermove', move, { passive: false });
  window.addEventListener('pointerup', end);
  window.addEventListener('pointercancel', end);
  window.addEventListener('touchmove', touchMove, { passive: false });
  if (slop === 0) begin();
}
