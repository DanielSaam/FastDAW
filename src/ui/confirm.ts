// Bestätigungsdialog im Look des Umbenennen-Dialogs (statt des Browser-confirm, das auf
// Android als Systemdialog aus dem Konsolen-Look fällt). Wie in Pro Tools: Löschen ist rot.
import type { App } from '../app';

export interface ConfirmOptions {
  /** Beschriftung der Bestätigen-Taste */
  ok?: string;
  /** Bestätigen-Taste rot (destruktive Aktion) */
  danger?: boolean;
}

export function confirmDialog(title: string, detail: string, opts: ConfirmOptions = {}): Promise<boolean> {
  return new Promise((resolve) => {
    const back = document.createElement('div');
    back.className = 'rename-backdrop';
    back.innerHTML = `
      <div class="rename-box confirm-box" role="alertdialog" aria-modal="true">
        <div class="rename-title"></div>
        <div class="confirm-detail"></div>
        <div class="rename-row confirm-row">
          <button type="button" class="hw-flat" data-cancel>Abbrechen</button>
          <button type="button" class="hw-flat ${opts.danger ? 'danger' : ''}" data-ok></button>
        </div>
      </div>`;
    back.querySelector('.rename-title')!.textContent = title;
    back.querySelector('.confirm-detail')!.textContent = detail;
    const ok = back.querySelector<HTMLButtonElement>('[data-ok]')!;
    ok.textContent = opts.ok ?? 'OK';
    const done = (v: boolean) => {
      back.remove();
      document.removeEventListener('keydown', onKey);
      resolve(v);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') done(false);
      else if (e.key === 'Enter') done(true);
    };
    ok.onclick = () => done(true);
    back.querySelector<HTMLButtonElement>('[data-cancel]')!.onclick = () => done(false);
    back.addEventListener('pointerdown', (e) => e.target === back && done(false));
    document.addEventListener('keydown', onKey);
    document.body.append(back);
    ok.focus();
  });
}

/** Fragt wie Pro Tools nach, bevor eine Spur gelöscht wird (Edit-Fenster und Mixer). */
export async function confirmRemoveTrack(app: App, id: string): Promise<boolean> {
  const t = app.track(id);
  if (!t) return false;
  if (t.kind === 'folder') {
    const detail = (t.folderId ? 'Die Spuren darin bleiben erhalten und rücken in den umgebenden Ordner.' : 'Die Spuren darin bleiben erhalten und stehen danach wieder für sich.') + (t.bus ? ' Der Kanalzug des Ordners (EQ, DYN, FX) geht verloren, die Spuren laufen wieder direkt auf den Master.' : '');
    if (!(await confirmDialog(`Ordner "${t.name}" löschen?`, detail, { ok: 'Löschen', danger: true }))) return false;
    return app.removeTrack(id);
  }
  const n = t.clips.length;
  const detail = n
    ? `Die Spur enthält ${n === 1 ? 'einen Clip' : `${n} Clips`}. Die Aufnahmen darauf werden endgültig gelöscht.`
    : 'Die Spur ist leer. Name, EQ- und Kompressor-Einstellungen gehen verloren.';
  if (!(await confirmDialog(`Spur "${t.name}" löschen?`, detail, { ok: 'Löschen', danger: true }))) return false;
  return app.removeTrack(id);
}
