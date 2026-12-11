// Kleines Aufklappmenü (wie die Popup-Menüs in Pro Tools, z. B. Track View oder Automationsmodus).
// Öffnet sich am Auslöser, bleibt im Bildschirm und schließt bei Tipp daneben oder Escape.

export interface MenuItem<T> {
  label: string;
  value: T;
  /** Haken davor (aktuelle Auswahl) */
  checked?: boolean;
  /** Zusatzklasse für Farbe (z. B. Automationsmodus) */
  cls?: string;
  disabled?: boolean;
  /** Trennlinie davor */
  sep?: boolean;
}

export function popupMenu<T>(anchor: HTMLElement, items: MenuItem<T>[], title?: string): Promise<T | null> {
  return new Promise((resolve) => {
    const back = document.createElement('div');
    back.className = 'menu-backdrop';
    const box = document.createElement('div');
    box.className = 'popup-menu';
    box.setAttribute('role', 'menu');
    if (title) {
      const h = document.createElement('div');
      h.className = 'menu-title';
      h.textContent = title;
      box.append(h);
    }
    const done = (v: T | null) => {
      back.remove();
      document.removeEventListener('keydown', onKey);
      resolve(v);
    };
    for (const it of items) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `menu-item ${it.cls ?? ''}${it.checked ? ' checked' : ''}${it.sep ? ' sep' : ''}`;
      b.setAttribute('role', 'menuitemradio');
      b.setAttribute('aria-checked', String(!!it.checked));
      b.disabled = !!it.disabled;
      b.innerHTML = '<i></i><span></span>';
      b.querySelector('span')!.textContent = it.label;
      b.onclick = () => done(it.value);
      box.append(b);
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // Escape schließt nur das Menü, nicht auch das Fenster darunter (Konsole, Rack)
      e.stopPropagation();
      done(null);
    };
    back.addEventListener('pointerdown', (e) => e.target === back && done(null));
    document.addEventListener('keydown', onKey);
    back.append(box);
    document.body.append(back);
    // Unter dem Auslöser, sonst darüber; nie aus dem Bildschirm
    const r = anchor.getBoundingClientRect();
    const w = box.offsetWidth, h = box.offsetHeight;
    const vw = window.innerWidth, vh = window.innerHeight;
    const left = Math.min(Math.max(4, r.left), vw - w - 4);
    let top = r.bottom + 2;
    if (top + h > vh - 4) top = Math.max(4, r.top - h - 2);
    box.style.left = `${left}px`;
    box.style.top = `${top}px`;
  });
}
