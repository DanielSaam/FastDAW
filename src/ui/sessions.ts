// Session-Browser im Stil des "Open Session"-Dialogs alter Pro-Tools-Versionen:
// Liste mit Name, Datum, Spuren, Länge und Größe, Tasten rechts daneben.
import type { App } from '../app';
import { formatBytes, storageStatus } from '../storage/persist';
import { MAX_NAME, type SessionInfo, type SessionSort, copyName, formatLength, formatSaved, sortSessions } from '../sessions';
import { confirmDialog } from './confirm';
import { renameDialog } from './rename';

const COLUMNS: { key: SessionSort; label: string; cls: string }[] = [
  { key: 'name', label: 'Name', cls: 'c-name' },
  { key: 'savedAt', label: 'Geändert', cls: 'c-date' },
  { key: 'tracks', label: 'Spuren', cls: 'c-num' },
  { key: 'length', label: 'Länge', cls: 'c-num' },
  { key: 'bytes', label: 'Größe', cls: 'c-num' },
];

export class SessionBrowser {
  readonly el: HTMLElement;
  private list: HTMLElement;
  private head: HTMLElement;
  private foot: HTMLElement;
  private sessions: SessionInfo[] = [];
  private selected: string | null = null;
  private sort: SessionSort = 'savedAt';
  private asc = false;
  private busy = false;
  /** Öffnet den Datei-Dialog für Backups (liegt im Session-Panel) */
  onRestore: () => void = () => {};

  constructor(private app: App) {
    this.el = document.createElement('div');
    this.el.className = 'sb-backdrop hidden';
    this.el.innerHTML = `
      <div class="sb-win" role="dialog" aria-modal="true" aria-label="Sessions">
        <div class="sb-title"><span>SESSIONS</span><button class="sb-close" aria-label="Schließen">✕</button></div>
        <div class="sb-body">
          <div class="sb-table">
            <div class="sb-head"></div>
            <div class="sb-list" role="listbox"></div>
          </div>
          <div class="sb-buttons">
            <button class="hw-flat sb-default" data-act="open">Öffnen</button>
            <button class="hw-flat" data-act="new">Neu…</button>
            <button class="hw-flat" data-act="dup">Duplizieren…</button>
            <button class="hw-flat" data-act="rename">Umbenennen…</button>
            <button class="hw-flat" data-act="restore">Backup laden…</button>
            <button class="hw-flat danger" data-act="delete">Löschen…</button>
          </div>
        </div>
        <div class="sb-foot"></div>
      </div>`;
    this.head = this.el.querySelector('.sb-head')!;
    this.list = this.el.querySelector('.sb-list')!;
    this.foot = this.el.querySelector('.sb-foot')!;

    for (const c of COLUMNS) {
      const b = document.createElement('button');
      b.className = `sb-col ${c.cls}`;
      b.dataset.sort = c.key;
      b.textContent = c.label;
      b.onclick = () => {
        if (this.sort === c.key) this.asc = !this.asc;
        else {
          this.sort = c.key;
          this.asc = c.key === 'name';
        }
        this.renderList();
      };
      this.head.append(b);
    }

    this.el.addEventListener('pointerdown', (e) => e.target === this.el && this.close());
    this.el.querySelector<HTMLButtonElement>('.sb-close')!.onclick = () => this.close();
    this.list.addEventListener('click', (e) => {
      const row = (e.target as HTMLElement).closest<HTMLElement>('.sb-row');
      if (!row) return;
      // Zweimal tippen auf dieselbe Zeile öffnet sie (wie Doppelklick im Pro-Tools-Dialog)
      if (this.selected === row.dataset.id && e.detail >= 2) void this.act('open');
      else this.select(row.dataset.id!);
    });
    this.el.querySelector('.sb-buttons')!.addEventListener('click', (e) => {
      const act = (e.target as HTMLElement).closest('button')?.dataset.act;
      if (act) void this.act(act);
    });
    this.el.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') this.close();
      else if (e.key === 'Enter' && !(e.target as HTMLElement).closest('button')) void this.act('open');
      else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const ids = this.sorted().map((s) => s.id);
        const i = ids.indexOf(this.selected ?? '');
        const next = ids[Math.max(0, Math.min(ids.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
        if (next) this.select(next);
      }
    });
  }

  get isOpen(): boolean {
    return !this.el.classList.contains('hidden');
  }

  async open(): Promise<void> {
    this.selected = this.app.project.id;
    this.el.classList.remove('hidden');
    await this.refresh();
    this.el.querySelector<HTMLElement>('.sb-default')!.focus();
  }

  close(): void {
    this.el.classList.add('hidden');
  }

  async refresh(): Promise<void> {
    this.sessions = await this.app.listSessions();
    if (!this.sessions.some((s) => s.id === this.selected)) this.selected = this.app.project.id;
    this.renderList();
    const st = await storageStatus();
    const total = st.usage !== null ? `Belegt ${formatBytes(st.usage)}${st.quota ? ` von ${formatBytes(st.quota)}` : ''}` : '';
    const n = this.sessions.length;
    this.foot.textContent = [`${n} ${n === 1 ? 'Session' : 'Sessions'}`, total].filter(Boolean).join(' · ');
  }

  private sorted(): SessionInfo[] {
    return sortSessions(this.sessions, this.sort, this.asc);
  }

  private renderList(): void {
    for (const b of this.head.querySelectorAll<HTMLElement>('.sb-col')) {
      const on = b.dataset.sort === this.sort;
      b.classList.toggle('on', on);
      b.dataset.dir = on ? (this.asc ? '▲' : '▼') : '';
    }
    const current = this.app.project.id;
    const now = Date.now();
    this.list.replaceChildren(
      ...this.sorted().map((s) => {
        const row = document.createElement('div');
        row.className = 'sb-row';
        row.dataset.id = s.id;
        row.setAttribute('role', 'option');
        row.classList.toggle('current', s.id === current);
        const cells: [string, string][] = [
          ['c-name', s.name],
          ['c-date', formatSaved(s.savedAt, now)],
          ['c-num', String(s.tracks)],
          ['c-num', s.length > 0 ? formatLength(s.length) : '—'],
          ['c-num', s.bytes > 0 ? formatBytes(s.bytes) : '—'],
        ];
        for (const [cls, text] of cells) {
          const c = document.createElement('span');
          c.className = cls;
          c.textContent = text;
          row.append(c);
        }
        return row;
      }),
    );
    this.select(this.selected);
  }

  private select(id: string | null): void {
    this.selected = id;
    for (const r of this.list.querySelectorAll<HTMLElement>('.sb-row')) {
      const on = r.dataset.id === id;
      r.classList.toggle('sel', on);
      r.setAttribute('aria-selected', String(on));
      if (on) r.scrollIntoView({ block: 'nearest' });
    }
    const isCurrent = id === this.app.project.id;
    const open = this.el.querySelector<HTMLButtonElement>('[data-act=open]')!;
    open.disabled = !id || isCurrent;
    open.textContent = isCurrent ? 'Ist offen' : 'Öffnen';
    for (const act of ['dup', 'rename', 'delete']) this.el.querySelector<HTMLButtonElement>(`[data-act=${act}]`)!.disabled = !id;
  }

  private info(id: string | null): SessionInfo | undefined {
    return this.sessions.find((s) => s.id === id);
  }

  private async act(act: string): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.run(act);
    } catch (err) {
      console.error(err);
      this.app.setStatus('Fehler: ' + (err as Error).message);
    } finally {
      this.busy = false;
    }
  }

  private async run(act: string): Promise<void> {
    const s = this.info(this.selected);
    const names = this.sessions.map((x) => x.name);
    if (act === 'open' && s && s.id !== this.app.project.id) {
      this.close();
      await this.app.openSession(s.id);
    } else if (act === 'new') {
      const name = await askName('Neue Session', 'Neue Session');
      if (name === null) return;
      this.close();
      await this.app.newSession(name);
    } else if (act === 'dup' && s) {
      const name = await askName(`„${s.name}“ duplizieren als`, copyName(s.name, names));
      if (name === null) return;
      this.selected = await this.app.duplicateSession(s.id, name);
      await this.refresh();
    } else if (act === 'rename' && s) {
      const name = await askName(`Session „${s.name}“ umbenennen`, s.name);
      if (name === null || name === s.name) return;
      await this.app.renameSession(s.id, name);
      await this.refresh();
    } else if (act === 'restore') {
      this.close();
      this.onRestore();
    } else if (act === 'delete' && s) {
      const isCurrent = s.id === this.app.project.id;
      const detail =
        (s.bytes > 0 ? `Aufnahmen, die keine andere Session benutzt, werden endgültig gelöscht (bis ${formatBytes(s.bytes)}).` : 'Die Session ist leer.') +
        (isCurrent ? ' Sie ist gerade offen; danach öffnet sich die zuletzt bearbeitete Session.' : '') +
        ' Tipp: vorher ein Backup speichern.';
      if (!(await confirmDialog(`Session „${s.name}“ löschen?`, detail, { ok: 'Löschen', danger: true }))) return;
      await this.app.deleteSession(s.id);
      this.selected = this.app.project.id;
      await this.refresh();
      this.app.setStatus(`Session gelöscht: ${s.name}`);
    }
  }
}

/** Namensdialog für Sessions (normale Groß-/Kleinschreibung, bis 40 Zeichen). */
export async function askName(title: string, current: string): Promise<string | null> {
  const v = await renameDialog(title, current, { maxLength: MAX_NAME, mixedCase: true });
  if (typeof v !== 'string') return null;
  return v.trim() || null;
}
