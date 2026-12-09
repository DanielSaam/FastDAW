// Dialoge für Mix/Edit-Gruppen und Ordner: Name, Art und die Spuren darin per Häkchenliste
// (auf dem Handy einfacher als Mehrfachauswahl im Edit-Fenster). Dazu das Menü am Gruppenbuchstaben.
import type { App } from '../app';
import { MAX_GROUPS, groupLetter } from '../groups';
import { type Track, canNest, folderOf, insideFolder } from '../model';
import { confirmRemoveTrack } from './confirm';
import { popupMenu } from './menu';

interface Choice {
  label: string;
  value: boolean;
}

interface DialogSpec {
  title: string;
  name: string;
  /** Umschalter (z. B. MIX, EDIT bzw. ORDNER/BUS); je Zeile zwei oder mehr Knöpfe */
  rows: { label: string; key: string; opts: Choice[]; multi?: boolean }[];
  values: Record<string, boolean>;
  tracks: { t: Track; note: string }[];
  checked: Set<string>;
  hint: (v: Record<string, boolean>) => string;
  ok: string;
  remove?: string;
}

interface DialogResult {
  name: string;
  values: Record<string, boolean>;
  ids: string[];
  remove: boolean;
}

function memberDialog(spec: DialogSpec): Promise<DialogResult | null> {
  return new Promise((resolve) => {
    const back = document.createElement('div');
    back.className = 'rename-backdrop';
    back.innerHTML = `
      <form class="rename-box member-box" role="dialog" aria-modal="true">
        <div class="rename-title"></div>
        <div class="member-head">
          <input class="rename-input member-name" autocomplete="off" autocapitalize="characters" spellcheck="false" enterkeyhint="done" maxlength="12" aria-label="Name">
          <div class="member-opts"></div>
        </div>
        <div class="member-list" role="group" aria-label="Spuren"></div>
        <div class="confirm-detail member-hint"></div>
        <div class="rename-row confirm-row">
          ${spec.remove ? '<button type="button" class="hw-flat danger" data-remove></button><span class="member-gap"></span>' : ''}
          <button type="button" class="hw-flat" data-cancel>Abbrechen</button>
          <button type="submit" class="hw-flat" data-ok></button>
        </div>
      </form>`;
    const form = back.querySelector('form')!;
    back.querySelector('.rename-title')!.textContent = spec.title;
    const name = back.querySelector<HTMLInputElement>('.member-name')!;
    name.value = spec.name;
    back.querySelector('[data-ok]')!.textContent = spec.ok;
    const rem = back.querySelector<HTMLButtonElement>('[data-remove]');
    if (rem) rem.textContent = spec.remove!;
    const values = { ...spec.values };
    const hint = back.querySelector<HTMLElement>('.member-hint')!;
    const opts = back.querySelector<HTMLElement>('.member-opts')!;
    const optBtns: { key: string; value: boolean; multi: boolean; el: HTMLButtonElement }[] = [];
    const refresh = () => {
      for (const b of optBtns) b.el.classList.toggle('on', b.multi ? values[b.key] : values[b.key] === b.value);
      hint.textContent = spec.hint(values);
    };
    for (const row of spec.rows) {
      for (const o of row.opts) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'hw-flat bounce-opt';
        b.textContent = o.label;
        b.title = row.label;
        b.onclick = () => {
          values[row.key] = row.multi ? !values[row.key] : o.value;
          refresh();
        };
        optBtns.push({ key: row.key, value: o.value, multi: !!row.multi, el: b });
        opts.append(b);
      }
    }
    const list = back.querySelector<HTMLElement>('.member-list')!;
    const checked = new Set(spec.checked);
    for (const { t, note } of spec.tracks) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'member-item';
      b.style.setProperty('--c', t.color);
      b.setAttribute('role', 'checkbox');
      b.innerHTML = '<i></i><span></span><small></small>';
      b.querySelector('span')!.textContent = t.name;
      b.querySelector('small')!.textContent = note;
      const sync = () => {
        b.classList.toggle('on', checked.has(t.id));
        b.setAttribute('aria-checked', String(checked.has(t.id)));
      };
      b.onclick = () => {
        if (checked.has(t.id)) checked.delete(t.id);
        else checked.add(t.id);
        sync();
      };
      sync();
      list.append(b);
    }
    if (!spec.tracks.length) list.innerHTML = '<div class="member-empty">Keine passenden Spuren</div>';
    refresh();
    const done = (r: DialogResult | null) => {
      back.remove();
      document.removeEventListener('keydown', onKey);
      resolve(r);
    };
    const result = (remove: boolean): DialogResult => ({
      name: name.value.trim().toUpperCase() || spec.name,
      values,
      // In Spurreihenfolge, wie die Liste
      ids: spec.tracks.map((x) => x.t.id).filter((id) => checked.has(id)),
      remove,
    });
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && done(null);
    form.onsubmit = (e) => {
      e.preventDefault();
      done(result(false));
    };
    // Enter in der Namenszeile übernimmt nur den Namen (Tastatur zu), nicht den ganzen Dialog
    name.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        name.blur();
      }
    });
    if (rem) rem.onclick = () => done(result(true));
    back.querySelector<HTMLButtonElement>('[data-cancel]')!.onclick = () => done(null);
    back.addEventListener('pointerdown', (e) => e.target === back && done(null));
    document.addEventListener('keydown', onKey);
    document.body.append(back);
  });
}

/**
 * Gruppe anlegen (groupId null) oder bearbeiten. preselect: Spur, aus deren Menü der Dialog kam.
 */
export async function groupDialog(app: App, groupId: string | null, preselect?: string): Promise<void> {
  const p = app.project;
  const g = app.group(groupId);
  if (!g && p.groups.length >= MAX_GROUPS) return app.setStatus(`Maximal ${MAX_GROUPS} Gruppen`);
  const tracks = p.tracks.filter((t) => !t.hidden);
  const checked = new Set(g ? tracks.filter((t) => t.groupId === g.id).map((t) => t.id) : preselect ? [preselect] : []);
  const r = await memberDialog({
    title: g ? `Gruppe ${groupLetter(p.groups, g.id)} bearbeiten` : 'Neue Gruppe',
    name: g?.name ?? `GRUPPE ${p.groups.length + 1}`,
    rows: [
      { label: 'Mix: Fader, Mute, Solo gemeinsam', key: 'mix', opts: [{ label: 'MIX', value: true }], multi: true },
      { label: 'Edit: Clips gemeinsam schneiden und verschieben', key: 'edit', opts: [{ label: 'EDIT', value: true }], multi: true },
    ],
    values: { mix: g?.mix ?? true, edit: g?.edit ?? true },
    tracks: tracks.map((t) => {
      const other = t.groupId && t.groupId !== g?.id ? app.group(t.groupId) : undefined;
      return { t, note: [t.kind === 'folder' ? (t.bus ? 'BUS' : 'ORDNER') : '', other ? `in ${app.groupLetter(t)}` : ''].filter(Boolean).join(' · ') };
    }),
    checked,
    hint: (v) => {
      const parts = [v.mix ? 'Fader (relativ), Mute und Solo' : '', v.edit ? 'Clips wählen, verschieben, trennen, duplizieren, löschen' : ''].filter(Boolean);
      return parts.length ? `Gemeinsam: ${parts.join('; ')}. REC bleibt einzeln (es nimmt immer eine Spur auf).` : 'Weder MIX noch EDIT: die Gruppe wirkt nicht.';
    },
    ok: g ? 'OK' : 'Anlegen',
    remove: g ? 'Auflösen' : undefined,
  });
  if (!r) return;
  if (g && r.remove) return app.deleteGroup(g.id);
  if (g) app.updateGroup(g.id, { name: r.name, mix: r.values.mix, edit: r.values.edit, ids: r.ids });
  else if (r.ids.length < 2) app.setStatus('Für eine Gruppe mindestens zwei Spuren wählen');
  else app.createGroup(r.name, r.ids, { mix: r.values.mix, edit: r.values.edit });
}

/** Ordner anlegen (folderId null) oder bearbeiten. */
export async function folderDialog(app: App, folderId: string | null, preselect?: string, bus = false): Promise<void> {
  const p = app.project;
  const f = folderId ? app.track(folderId) : undefined;
  // Auch Ordner lassen sich hineinlegen (Ordner im Ordner), nur nicht der Ordner selbst oder einer, in dem er liegt
  const tracks = p.tracks.filter((t) => !t.hidden && t.id !== f?.id && !(f && insideFolder(p.tracks, f, t.id)) && (!f || t.folderId === f.id || canNest(p.tracks, t, f.id)));
  const checked = new Set(f ? tracks.filter((t) => t.folderId === f.id).map((t) => t.id) : preselect ? [preselect] : []);
  const r = await memberDialog({
    title: f ? `Ordner "${f.name}" bearbeiten` : 'Neuer Ordner',
    name: f?.name ?? (bus ? 'BUS' : 'ORDNER'),
    rows: [{ label: 'Art des Ordners', key: 'bus', opts: [{ label: 'ORDNER', value: false }, { label: 'ROUTING (BUS)', value: true }] }],
    values: { bus: f?.bus ?? bus },
    tracks: tracks.map((t) => {
      const in_ = folderOf(p.tracks, t);
      const kind = t.kind === 'folder' ? (t.bus ? 'BUS' : 'ORDNER') : '';
      return { t, note: [kind, in_ && in_.id !== f?.id ? `in ${in_.name}` : ''].filter(Boolean).join(' · ') };
    }),
    checked,
    hint: (v) =>
      v.bus
        ? 'Routing-Ordner: eigener Kanalzug im Mixer (EQ, DYN, FX, Fader). Die Spuren laufen dort hinein und dann auf den Master, z. B. alle Drums gemeinsam komprimieren.'
        : 'Ordner: nur zum Ordnen, auf- und zuklappbar. Am Klang ändert sich nichts. Solo und Mute am Ordner wirken auf alle Spuren darin.',
    ok: f ? 'OK' : 'Anlegen',
    remove: f ? 'Ordner löschen' : undefined,
  });
  if (!r) return;
  if (f && r.remove) {
    await confirmRemoveTrack(app, f.id);
    return;
  }
  if (f) app.updateFolder(f.id, { name: r.name, bus: r.values.bus, ids: r.ids });
  else app.createFolder(r.name, r.values.bus, r.ids);
}

/** Antippen des Gruppenbuchstabens: Gruppe ab-/einschalten, bearbeiten, auflösen. */
export async function groupMenu(app: App, anchor: HTMLElement, trackId: string): Promise<void> {
  const t = app.track(trackId);
  const g = app.group(t?.groupId ?? null);
  if (!t || !g) return;
  const v = await popupMenu<'toggle' | 'edit' | 'leave' | 'new'>(
    anchor,
    [
      { label: g.on ? 'Gruppe aus (Spuren einzeln)' : 'Gruppe wieder aktiv', value: 'toggle' },
      { label: 'Bearbeiten…', value: 'edit', sep: true },
      { label: `${t.name} aus der Gruppe nehmen`, value: 'leave' },
      { label: 'Neue Gruppe…', value: 'new', sep: true },
    ],
    `Gruppe ${app.groupLetter(t)}: ${g.name}${g.on ? '' : ' (aus)'}`,
  );
  if (v === 'toggle') app.toggleGroup(g.id);
  else if (v === 'edit') await groupDialog(app, g.id);
  else if (v === 'new') await groupDialog(app, null, trackId);
  else if (v === 'leave') {
    t.groupId = null;
    app.changed(true);
  }
}
