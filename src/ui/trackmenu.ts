// Spurmenü (Mono/Stereo, Bounce in Place, Ausblenden), Auswahl beim Anlegen einer Spur,
// Liste der ausgeblendeten Spuren und der Bounce-Dialog. Wird vom Edit-Fenster (Spurname) und
// vom Mixer (Scribble-Strip) geöffnet.
import type { App } from '../app';
import { popupMenu } from './menu';
import { confirmRemoveTrack } from './confirm';
import { DELETE, renameDialog } from './rename';

type TrackAct = 'rename' | 'mono' | 'stereo' | 'bounce' | 'hide' | 'delete';

/** Neue Spur: erst fragen, ob mono oder stereo (wie "New Track" in Pro Tools). */
export async function chooseNewTrack(app: App, anchor: HTMLElement): Promise<boolean> {
  const v = await popupMenu<'mono' | 'stereo'>(
    anchor,
    [
      { label: 'Mono-Spur', value: 'mono' },
      { label: 'Stereo-Spur', value: 'stereo' },
    ],
    'Neue Spur',
  );
  if (!v) return false;
  return app.addTrack(v === 'stereo') !== null;
}

export async function trackMenu(app: App, anchor: HTMLElement, trackId: string): Promise<void> {
  const t = app.track(trackId);
  if (!t) return;
  const busy = app.engine.recording;
  const v = await popupMenu<TrackAct>(
    anchor,
    [
      { label: 'Umbenennen…', value: 'rename' },
      { label: 'Mono', value: 'mono', checked: !t.stereo, disabled: busy, sep: true },
      { label: 'Stereo', value: 'stereo', checked: t.stereo, disabled: busy },
      { label: 'Bounce in Place…', value: 'bounce', sep: true, disabled: busy || !t.clips.length || app.bouncing },
      { label: 'Ausblenden (inaktiv)', value: 'hide', disabled: busy },
      { label: 'Spur löschen…', value: 'delete', sep: true, cls: 'danger', disabled: busy },
    ],
    t.name,
  );
  if (v === 'rename') {
    const name = await renameDialog('Spur umbenennen', t.name, { maxLength: 12, deletable: true });
    if (name === DELETE) await confirmRemoveTrack(app, trackId);
    else if (name) {
      t.name = name;
      app.changed(true);
    }
  } else if (v === 'mono' || v === 'stereo') app.setTrackStereo(trackId, v === 'stereo');
  else if (v === 'bounce') await bounceDialog(app, trackId);
  else if (v === 'hide') app.hideTrack(trackId);
  else if (v === 'delete') await confirmRemoveTrack(app, trackId);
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
