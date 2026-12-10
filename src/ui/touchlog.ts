// Touch-Protokoll zur Fehlersuche auf echten Geräten: zeigt die letzten Pointer-/Touch-Events
// und die Schritte des Umsortierens in einem kleinen Kasten. Einschalten mit ?touchlog in der
// Adresse (bleibt an, bis ?touchlog=0 geladen wird). Kostet nichts, solange es aus ist.

const KEY = 'fastdaw.touchlog';
const MAX = 18;
let box: HTMLElement | null = null;
const lines: string[] = [];
/** Bewegungen (pointermove, touchmove, scroll) laufen in einer Sammelzeile zusammen */
let moveLine = -1;
let mv = { p: 0, t: 0, tPrevented: 0, tUncancelable: 0, scroll: 0, at: '' };

export function touchLogOn(): boolean {
  return box !== null;
}

/** Eintrag ins Protokoll (no-op, wenn aus) */
export function trace(msg: string): void {
  if (!box) return;
  push(msg);
}

function push(msg: string): void {
  const t = (performance.now() / 1000).toFixed(2);
  lines.push(`${t} ${msg}`);
  while (lines.length > MAX) {
    lines.shift();
    moveLine--;
  }
  paint();
}

function paint(): void {
  if (box) box.textContent = lines.join('\n');
}

function desc(t: EventTarget | null): string {
  if (!(t instanceof Element)) return String(t === window ? 'window' : t);
  const cls = typeof t.className === 'string' ? t.className.split(' ').filter(Boolean)[0] : '';
  return t.tagName.toLowerCase() + (cls ? '.' + cls : '');
}

function moved(kind: 'p' | 't' | 'scroll', at: string, prevented = false, cancelable = true): void {
  if (moveLine !== lines.length - 1 || moveLine < 0) {
    mv = { p: 0, t: 0, tPrevented: 0, tUncancelable: 0, scroll: 0, at: '' };
    push('');
    moveLine = lines.length - 1;
  }
  if (kind === 'p') mv.p++;
  else if (kind === 't') {
    mv.t++;
    if (prevented) mv.tPrevented++;
    if (!cancelable) mv.tUncancelable++;
  } else mv.scroll++;
  if (at) mv.at = at;
  const t = (performance.now() / 1000).toFixed(2);
  lines[moveLine] = `${t} moves p×${mv.p} t×${mv.t} (prev ${mv.tPrevented}, uncancelable ${mv.tUncancelable}) scroll×${mv.scroll} @${mv.at}`;
  paint();
}

export function installTouchLog(): void {
  const q = new URLSearchParams(location.search).get('touchlog');
  if (q !== null) localStorage.setItem(KEY, q === '0' ? '' : '1');
  if (!localStorage.getItem(KEY)) return;
  box = document.createElement('pre');
  box.className = 'touch-log';
  document.body.append(box);
  const script = document.querySelector<HTMLScriptElement>('script[type=module][src]')?.src.split('/').pop() ?? 'dev';
  push(`touchlog ${script} ${innerWidth}×${innerHeight} dpr ${devicePixelRatio}`);
  push(navigator.userAgent.replace(/^Mozilla\/5\.0 /, '').slice(0, 90));
  const opt = { capture: true, passive: true } as const;
  const pe = (e: PointerEvent) => `${e.pointerType}#${e.pointerId}`;
  for (const type of ['pointerdown', 'pointerup', 'pointercancel', 'lostpointercapture'] as const) {
    window.addEventListener(type, (e) => push(`${type.replace('pointer', 'p.')} ${pe(e)} ${desc(e.target)}`), opt);
  }
  window.addEventListener('pointermove', (e) => moved('p', `${Math.round(e.clientX)},${Math.round(e.clientY)}`), opt);
  for (const type of ['touchstart', 'touchend', 'touchcancel'] as const) {
    window.addEventListener(type, (e) => push(`${type} n=${e.touches.length} ${desc(e.target)} c=${e.cancelable ? 1 : 0}`), opt);
  }
  // Nach allen Handlern nachsehen, ob jemand das Scrollen verhindert hat
  window.addEventListener('touchmove', (e) => {
    const tc = e.touches[0];
    const at = tc ? `${Math.round(tc.clientX)},${Math.round(tc.clientY)}` : '';
    setTimeout(() => moved('t', at, e.defaultPrevented, e.cancelable), 0);
  }, opt);
  for (const type of ['contextmenu', 'selectstart', 'dragstart'] as const) {
    window.addEventListener(type, (e) => setTimeout(() => push(`${type} ${desc(e.target)} p=${e.defaultPrevented ? 1 : 0}`), 0), opt);
  }
  document.addEventListener('scroll', (e) => moved('scroll', desc(e.target)), opt);
}
