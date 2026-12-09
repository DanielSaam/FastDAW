// Farbwahl für Spuren und Ordner: Palette wie in alten DAWs, ein Tipp übernimmt die Farbe.
// Die Farbe färbt Spurkopf, Clips, das Farbetikett über dem Kanalzug und den Scribble-Strip.
import type { App } from '../app';
import { TRACK_PALETTE, folderContents } from '../model';

/** Bei Ordnern: Farbe auch für alles darin übernehmen (zuletzt gewählt merken) */
let withContents = true;

export function colorDialog(app: App, trackId: string): Promise<void> {
  const t = app.track(trackId);
  if (!t) return Promise.resolve();
  const folder = t.kind === 'folder' && folderContents(app.project, t.id).length > 0;
  return new Promise((resolve) => {
    const back = document.createElement('div');
    back.className = 'rename-backdrop';
    back.innerHTML = `
      <div class="rename-box color-box" role="dialog" aria-modal="true">
        <div class="rename-title"></div>
        <div class="color-grid" role="radiogroup" aria-label="Farbe"></div>
        <div class="rename-row confirm-row">
          ${folder ? '<button type="button" class="hw-flat bounce-opt color-all" title="Farbe auch für die Spuren und Unterordner im Ordner">AUCH INHALT</button><span class="member-gap"></span>' : ''}
          <button type="button" class="hw-flat" data-cancel>Abbrechen</button>
        </div>
      </div>`;
    back.querySelector('.rename-title')!.textContent = `Farbe: ${t.name}`;
    const grid = back.querySelector<HTMLElement>('.color-grid')!;
    const done = () => {
      back.remove();
      document.removeEventListener('keydown', onKey);
      resolve();
    };
    for (const c of TRACK_PALETTE) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'color-swatch' + (c === t.color.toLowerCase() ? ' on' : '');
      b.style.setProperty('--sc', c);
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(c === t.color.toLowerCase()));
      b.setAttribute('aria-label', c);
      b.onclick = () => {
        app.setTrackColor(t.id, c, folder && withContents);
        done();
      };
      grid.append(b);
    }
    const all = back.querySelector<HTMLButtonElement>('.color-all');
    if (all) {
      const sync = () => all.classList.toggle('on', withContents);
      all.onclick = () => {
        withContents = !withContents;
        sync();
      };
      sync();
    }
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && done();
    back.querySelector<HTMLButtonElement>('[data-cancel]')!.onclick = done;
    back.addEventListener('pointerdown', (e) => e.target === back && done());
    document.addEventListener('keydown', onKey);
    document.body.append(back);
  });
}
