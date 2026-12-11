// Spurmenü (Mono/Stereo, Bounce in Place, Ausblenden), Auswahl beim Anlegen einer Spur,
// Liste der ausgeblendeten Spuren und der Bounce-Dialog. Wird vom Edit-Fenster (Spurname) und
// vom Mixer (Scribble-Strip) geöffnet.
import type { App } from '../app';
import { popupMenu } from './menu';
import { confirmDialog, confirmRemoveTrack } from './confirm';
import { DELETE, renameDialog } from './rename';
import { folderDialog, groupDialog } from './groups';
import { colorDialog } from './color';
import { canNest, insideFolder } from '../model';
import { stepDrop } from '../order';
import { instrumentSheet } from './instrument';

type TrackAct = 'inst' | 'midiClip' | 'takes' | 'clearTakes' | 'up' | 'down' | 'rename' | 'color' | 'mono' | 'stereo' | 'bounce' | 'hide' | 'delete' | 'group' | 'folder' | 'into' | 'collapse';

/** Neue Spur: erst fragen, ob mono oder stereo (wie "New Track" in Pro Tools). */
export async function chooseNewTrack(app: App, anchor: HTMLElement): Promise<boolean> {
  const v = await popupMenu<'mono' | 'stereo' | 'inst' | 'folder' | 'bus' | 'group'>(
    anchor,
    [
      { label: 'Mono-Spur', value: 'mono' },
      { label: 'Stereo-Spur', value: 'stereo' },
      { label: 'Instrument-Spur (Piano Roll)', value: 'inst' },
      { label: 'Ordner…', value: 'folder', sep: true },
      { label: 'Routing-Ordner (Bus)…', value: 'bus' },
      { label: 'Gruppe…', value: 'group', sep: true },
    ],
    'Neu',
  );
  if (!v) return false;
  const before = app.project.tracks.length;
  if (v === 'folder' || v === 'bus') await folderDialog(app, null, undefined, v === 'bus');
  else if (v === 'group') {
    await groupDialog(app, null, app.ui.selectedTrackId ?? undefined);
    return false;
  } else if (v === 'inst') {
    const t = app.addInstrumentTrack();
    // Gleich einen leeren Clip am Cursor, damit die Piano Roll sofort etwas zum Bearbeiten hat
    if (t) app.createMidiClip(t.id, app.ui.cursor);
    return t !== null;
  } else return app.addTrack(v === 'stereo') !== null;
  return app.project.tracks.length > before;
}

export async function trackMenu(app: App, anchor: HTMLElement, trackId: string): Promise<void> {
  const t = app.track(trackId);
  if (!t) return;
  const busy = app.engine.recording;
  const folder = t.kind === 'folder';
  const group = app.group(t.groupId);
  // Verschieben ohne Ziehen: auf Android greift das Ziehen nicht überall zuverlässig
  const up = stepDrop(app.project.tracks, trackId, -1);
  const down = stepDrop(app.project.tracks, trackId, 1);
  const move = [
    { label: '▲ Nach oben', value: 'up' as const, disabled: busy || !up },
    { label: '▼ Nach unten', value: 'down' as const, disabled: busy || !down },
  ];
  const items = folder
    ? [
        { label: 'Umbenennen…', value: 'rename' as const },
        { label: 'Farbe…', value: 'color' as const },
        { label: t.collapsed ? 'Aufklappen' : 'Zuklappen', value: 'collapse' as const },
        { label: 'Ordner bearbeiten…', value: 'folder' as const, sep: true },
        { label: t.folderId ? `In Ordner: ${app.track(t.folderId)?.name ?? ''}…` : 'In Ordner…', value: 'into' as const },
        { label: group ? `Gruppe ${app.groupLetter(t)}: ${group.name}…` : 'Gruppe…', value: 'group' as const },
        { ...move[0], sep: true },
        move[1],
        { label: 'Ordner löschen…', value: 'delete' as const, sep: true, cls: 'danger', disabled: busy },
      ]
    : [
        ...(t.instrument
          ? [
              { label: 'Instrument…', value: 'inst' as const },
              { label: 'Neuer MIDI-Clip am Cursor', value: 'midiClip' as const, disabled: busy },
            ]
          : []),
        { label: 'Umbenennen…', value: 'rename' as const, sep: !!t.instrument },
        { label: 'Farbe…', value: 'color' as const },
        { label: 'Mono', value: 'mono' as const, checked: !t.stereo, disabled: busy, sep: true },
        { label: 'Stereo', value: 'stereo' as const, checked: t.stereo, disabled: busy },
        // Takes der Loop-Aufnahme: Take-Spuren unter der Spur zeigen bzw. alle löschen
        ...(t.takes.length
          ? [
              { label: `Takes zeigen (${t.takes.length})`, value: 'takes' as const, checked: !!app.ui.takesOpen[t.id], sep: true },
              { label: 'Takes löschen…', value: 'clearTakes' as const, disabled: busy },
            ]
          : []),
        { label: group ? `Gruppe ${app.groupLetter(t)}: ${group.name}…` : 'Gruppe…', value: 'group' as const, sep: true },
        { label: t.folderId ? `Ordner: ${app.track(t.folderId)?.name ?? ''}…` : 'In Ordner…', value: 'folder' as const },
        { label: 'Bounce in Place…', value: 'bounce' as const, sep: true, disabled: busy || !t.clips.length || app.bouncing },
        { label: 'Ausblenden (inaktiv)', value: 'hide' as const, disabled: busy },
        { ...move[0], sep: true },
        move[1],
        { label: 'Spur löschen…', value: 'delete' as const, sep: true, cls: 'danger', disabled: busy },
      ];
  const v = await popupMenu<TrackAct>(anchor, items, t.name);
  if (v === 'up' && up) app.moveTrack(trackId, up);
  else if (v === 'down' && down) app.moveTrack(trackId, down);
  else if (v === 'rename') {
    const name = await renameDialog(folder ? 'Ordner umbenennen' : 'Spur umbenennen', t.name, { maxLength: 12, deletable: !folder });
    if (name === DELETE) await confirmRemoveTrack(app, trackId);
    else if (name) {
      t.name = name;
      app.changed(true);
    }
  } else if (v === 'color') await colorDialog(app, trackId);
  else if (v === 'into') await chooseFolder(app, anchor, trackId);
  else if (v === 'takes') app.toggleTakes(trackId);
  else if (v === 'inst') await instrumentSheet(app, trackId, () => app.emit(true));
  else if (v === 'midiClip') app.createMidiClip(trackId, app.ui.cursor);
  else if (v === 'clearTakes') {
    const ok = await confirmDialog(`Alle ${t.takes.length} Takes von ${t.name} löschen?`, 'Der Comp auf der Spur bleibt erhalten. Rückgängig mit Undo.', { ok: 'Löschen', danger: true });
    if (ok) app.clearTakes(trackId);
  } else if (v === 'mono' || v === 'stereo') app.setTrackStereo(trackId, v === 'stereo');
  else if (v === 'bounce') await bounceDialog(app, trackId);
  else if (v === 'hide') app.hideTrack(trackId);
  else if (v === 'collapse') app.toggleFolder(trackId);
  else if (v === 'group') await groupDialog(app, group?.id ?? null, trackId);
  else if (v === 'folder') {
    if (folder) await folderDialog(app, trackId);
    else await chooseFolder(app, anchor, trackId);
  } else if (v === 'delete') await confirmRemoveTrack(app, trackId);
}

/** Spur in einen Ordner legen, herausnehmen oder einen neuen Ordner dafür anlegen. */
async function chooseFolder(app: App, anchor: HTMLElement, trackId: string): Promise<void> {
  const t = app.track(trackId);
  if (!t) return;
  // Ein Ordner kann in einen anderen, aber nicht in sich selbst oder zu tief
  const folders = app.project.tracks.filter((x) => x.kind === 'folder' && x.id !== t.id && !insideFolder(app.project.tracks, x, t.id));
  const v = await popupMenu<string>(
    anchor,
    [
      ...folders.map((f) => ({ label: `${f.name}${f.bus ? ' (Bus)' : ''}`, value: f.id, checked: t.folderId === f.id, disabled: !canNest(app.project.tracks, t, f.id) })),
      { label: 'Kein Ordner', value: '', checked: !t.folderId, sep: folders.length > 0 },
      { label: 'Neuer Ordner…', value: 'new', sep: true },
      { label: 'Neuer Routing-Ordner (Bus)…', value: 'bus' },
    ],
    `${t.name}: Ordner`,
  );
  if (v === null) return;
  if (v === 'new' || v === 'bus') await folderDialog(app, null, trackId, v === 'bus');
  else app.moveToFolder(trackId, v || null);
}

/** Ausgeblendete Spuren auflisten; antippen blendet wieder ein (bleibt stumm). */
export async function hiddenMenu(app: App, anchor: HTMLElement): Promise<void> {
  const hidden = app.hiddenTracks;
  if (!hidden.length) return;
  const id = await popupMenu<string>(
    anchor,
    hidden.map((t) => ({ label: `${t.name}${t.stereo ? ' (st)' : ''}`, value: t.id })),
    'Einblenden',
  );
  if (id) app.showTrack(id);
}

interface BounceChoice {
  postFader: boolean;
  target: 'new' | 'same';
  original: 'mute' | 'hide';
}

/** Letzte Wahl merken (wie Pro Tools die Commit-Optionen) */
const last: BounceChoice = { postFader: false, target: 'new', original: 'hide' };

const ROWS: { key: keyof BounceChoice; label: string; opts: [BounceChoice[keyof BounceChoice], string][] }[] = [
  { key: 'postFader', label: 'Abgriff', opts: [[false, 'PRE FADER'], [true, 'POST FADER']] },
  { key: 'target', label: 'Ergebnis', opts: [['new', 'NEUE SPUR'], ['same', 'GLEICHE SPUR']] },
  { key: 'original', label: 'Original', opts: [['hide', 'AUSBLENDEN'], ['mute', 'STUMM']] },
];

function detail(c: BounceChoice): string {
  const fader = c.postFader
    ? 'Fader, Pan und deren Automation werden eingerechnet und stehen danach auf 0 dB / Mitte.'
    : 'Fader, Pan und Automation bleiben live regelbar.';
  return `Rendert Clips, Fades, EQ, DYN und FX-Rack. ${fader} Sends bleiben live.`;
}

/**
 * Bounce in Place: Optionen wählen und rendern. Das Original bleibt erhalten (stumm oder
 * ausgeblendet) und lässt sich über das Spurmenü bzw. die Liste der ausgeblendeten Spuren zurückholen.
 */
export function bounceDialog(app: App, trackId: string): Promise<void> {
  const t = app.track(trackId);
  if (!t) return Promise.resolve();
  const choice: BounceChoice = { ...last };
  return new Promise((resolve) => {
    const back = document.createElement('div');
    back.className = 'rename-backdrop';
    back.innerHTML = `
      <div class="rename-box bounce-box" role="dialog" aria-modal="true">
        <div class="rename-title"></div>
        <div class="bounce-rows"></div>
        <div class="confirm-detail bounce-detail"></div>
        <div class="rename-row confirm-row">
          <button type="button" class="hw-flat" data-cancel>Abbrechen</button>
          <button type="button" class="hw-flat" data-ok>Bounce</button>
        </div>
      </div>`;
    back.querySelector('.rename-title')!.textContent = `Bounce in Place: ${t.name}`;
    const rows = back.querySelector<HTMLElement>('.bounce-rows')!;
    const info = back.querySelector<HTMLElement>('.bounce-detail')!;
    const btns: { key: keyof BounceChoice; value: unknown; el: HTMLButtonElement }[] = [];
    const refresh = () => {
      for (const b of btns) b.el.classList.toggle('on', choice[b.key] === b.value);
      info.textContent = detail(choice);
    };
    for (const row of ROWS) {
      const label = document.createElement('span');
      label.className = 'bounce-label';
      label.textContent = row.label;
      rows.append(label);
      for (const [value, text] of row.opts) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'hw-flat bounce-opt';
        b.textContent = text;
        b.onclick = () => {
          (choice as unknown as Record<string, unknown>)[row.key] = value;
          refresh();
        };
        btns.push({ key: row.key, value, el: b });
        rows.append(b);
      }
    }
    refresh();
    const close = () => {
      back.remove();
      document.removeEventListener('keydown', onKey);
    };
    const run = async () => {
      close();
      Object.assign(last, choice);
      await app.bounceTrack(trackId, choice);
      resolve();
    };
    const cancel = () => {
      close();
      resolve();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') cancel();
      else if (e.key === 'Enter') void run();
    };
    back.querySelector<HTMLButtonElement>('[data-ok]')!.onclick = () => void run();
    back.querySelector<HTMLButtonElement>('[data-cancel]')!.onclick = cancel;
    back.addEventListener('pointerdown', (e) => e.target === back && cancel());
    document.addEventListener('keydown', onKey);
    document.body.append(back);
  });
}
