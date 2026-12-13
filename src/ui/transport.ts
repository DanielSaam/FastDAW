// Obere Leiste: Fensterwahl, Werkzeuge, Transport, Zähler, Tempo/Klick, Session-Menü.
import type { App, View } from '../app';
import { setText } from './controls';

const ICONS = {
  rtz: '<svg viewBox="0 0 24 24"><rect x="4" y="5" width="2.5" height="14"/><path d="M20 5v14L8 12z"/></svg>',
  rew: '<svg viewBox="0 0 24 24"><path d="M12 5v14L3 12zM21 5v14l-9-7z"/></svg>',
  stop: '<svg viewBox="0 0 24 24"><rect x="5" y="5" width="14" height="14"/></svg>',
  play: '<svg viewBox="0 0 24 24"><path d="M6 4v16l14-8z"/></svg>',
  // Play mit Loop-Pfeil, wie die Play-Taste in Pro Tools bei Loop Playback
  playLoop:
    '<svg viewBox="0 0 24 24"><path d="M8 3v11l9-5.5z"/><path d="M4 12v4a3 3 0 003 3h10a3 3 0 003-3v-3" stroke="currentColor" stroke-width="2" fill="none"/><path d="M17 15l3-3 3 3z"/></svg>',
  ffw: '<svg viewBox="0 0 24 24"><path d="M3 5v14l9-7zM12 5v14l9-7z"/></svg>',
  rec: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="7"/></svg>',
  grab: '<svg viewBox="0 0 24 24"><path d="M8 11V5.5a1.5 1.5 0 013 0V10h.5V4a1.5 1.5 0 013 0v6h.5V5.5a1.5 1.5 0 013 0V15c0 3.5-2.5 6-6 6h-1c-2.5 0-3.8-1-5-3l-3-5a1.4 1.4 0 012.3-1.6L8 13z"/></svg>',
  select: '<svg viewBox="0 0 24 24"><path d="M9 3h6M9 21h6M12 3v18" stroke="currentColor" stroke-width="2" fill="none"/></svg>',
  split: '<svg viewBox="0 0 24 24"><path d="M3 7h7v10H3zM14 7h7v10h-7z"/><path d="M12 2v20" stroke="currentColor" stroke-width="1.5"/></svg>',
  del: '<svg viewBox="0 0 24 24"><path d="M6 7h12l-1 13H7zM9 4h6l1 2H8z"/></svg>',
  undo: '<svg viewBox="0 0 24 24"><path d="M9 4L3 10l6 6v-4h5a4 4 0 010 8h-3v3h3a7 7 0 000-14H9z"/></svg>',
  redo: '<svg viewBox="0 0 24 24"><path d="M15 4l6 6-6 6v-4h-5a4 4 0 000 8h3v3h-3a7 7 0 010-14h5z"/></svg>',
  menu: '<svg viewBox="0 0 24 24"><path d="M4 6h16v2H4zM4 11h16v2H4zM4 16h16v2H4z"/></svg>',
  zin: '<svg viewBox="0 0 24 24"><circle cx="10" cy="10" r="6" stroke="currentColor" stroke-width="2" fill="none"/><path d="M7 9h6v2H7zM9 7h2v6H9zM14 15l6 6-1.5 1.5-6-6z"/></svg>',
  zout: '<svg viewBox="0 0 24 24"><circle cx="10" cy="10" r="6" stroke="currentColor" stroke-width="2" fill="none"/><path d="M7 9h6v2H7zM14 15l6 6-1.5 1.5-6-6z"/></svg>',
};

function btn(cls: string, html: string, title: string): HTMLButtonElement {
  const b = document.createElement('button');
  b.className = cls;
  b.innerHTML = html;
  b.title = title;
  b.setAttribute('aria-label', title);
  return b;
}

export class TransportBar {
  readonly el: HTMLElement;
  private counterMain: HTMLElement;
  private counterSub: HTMLElement;
  private bpm: HTMLButtonElement;
  private refs: Record<string, HTMLButtonElement> = {};
  private status: HTMLElement;

  constructor(
    private app: App,
    private actions: { zoom: (f: number) => void; menu: () => void; console: () => void; consoleOpen: () => boolean },
  ) {
    this.el = document.createElement('header');
    this.el.className = 'topbar';

    const views = document.createElement('div');
    views.className = 'seg seg-views';
    const vEdit = btn('seg-btn', 'EDIT', 'Edit-Fenster');
    const vMix = btn('seg-btn', 'MIX', 'Mix-Fenster');
    // Aufnahme-Ansicht gibt es nur im Hochformat (eine Hand am Handy, das Mikrofon in der anderen)
    const vRec = btn('seg-btn portrait-only', 'REC', 'Aufnahme-Ansicht');
    vEdit.onclick = () => this.setView('edit');
    vMix.onclick = () => this.setView('mix');
    vRec.onclick = () => this.setView('rec');
    // Mastering-Konsole: liegt über allen Ansichten, darum keine eigene View
    const vMst = btn('seg-btn view-mst', '<span class="mst-long">MASTER</span><span class="mst-short">MST</span>', 'Mastering-Konsole (Strg+Alt+K)');
    vMst.onclick = () => actions.console();
    views.append(vEdit, vMix, vRec, vMst);

    // Undo/Redo: in beiden Fenstern sichtbar
    const hist = document.createElement('div');
    hist.className = 'seg seg-hist';
    const undo = btn('seg-btn icon', ICONS.undo, 'Rückgängig (Strg+Z)');
    const redo = btn('seg-btn icon', ICONS.redo, 'Wiederholen (Strg+Umschalt+Z)');
    undo.onclick = () => app.undo();
    redo.onclick = () => app.redo();
    hist.append(undo, redo);

    const tools = document.createElement('div');
    tools.className = 'seg edit-only seg-tools';
    const tGrab = btn('seg-btn icon', ICONS.grab, 'Grabber: Clips verschieben');
    const tSel = btn('seg-btn icon', ICONS.select, 'Selector: Cursor setzen');
    const tGrid = btn('seg-btn', 'GRID', 'Grid/Slip: am Raster einrasten');
    tGrab.onclick = () => ((app.ui.tool = 'grab'), app.emit());
    tSel.onclick = () => ((app.ui.tool = 'select'), app.emit());
    tGrid.onclick = () => ((app.ui.grid = !app.ui.grid), app.emit());
    const split = btn('seg-btn icon', ICONS.split, 'Clip am Cursor trennen');
    const del = btn('seg-btn icon', ICONS.del, 'Gewählten Clip löschen');
    split.onclick = () => app.splitAtCursor();
    del.onclick = () => app.deleteSelectedClip();
    const zin = btn('seg-btn icon opt-narrow', ICONS.zin, 'Hineinzoomen');
    const zout = btn('seg-btn icon opt-narrow', ICONS.zout, 'Herauszoomen');
    zin.onclick = () => actions.zoom(1.5);
    zout.onclick = () => actions.zoom(1 / 1.5);
    tools.append(tGrab, tSel, tGrid, split, del, zout, zin);

    const transport = document.createElement('div');
    transport.className = 'transport';
    const rtz = btn('tp', ICONS.rtz, 'Zum Anfang');
    const rew = btn('tp opt-narrow', ICONS.rew, 'Einen Takt zurück');
    const stop = btn('tp', ICONS.stop, 'Stop');
    const play = btn('tp tp-play', ICONS.play, 'Play');
    const ffw = btn('tp opt-narrow', ICONS.ffw, 'Einen Takt vor');
    const rec = btn('tp tp-rec', ICONS.rec, 'Aufnahme');
    rtz.onclick = () => app.rewindToStart();
    rew.onclick = () => app.nudge(-1);
    ffw.onclick = () => app.nudge(1);
    stop.onclick = () => app.stop();
    play.onclick = () => app.togglePlay();
    rec.onclick = () => app.toggleRecord();
    transport.append(rtz, rew, stop, play, ffw, rec);

    const counter = document.createElement('div');
    counter.className = 'counter lcd';
    this.counterMain = document.createElement('div');
    this.counterMain.className = 'counter-main';
    this.counterSub = document.createElement('div');
    this.counterSub.className = 'counter-sub';
    counter.append(this.counterMain, this.counterSub);

    const tempo = document.createElement('div');
    tempo.className = 'seg seg-tempo';
    this.bpm = btn('seg-btn lcd-btn', '', 'Tempo ändern');
    this.bpm.onclick = () => {
      const v = prompt('Tempo (BPM)', String(app.project.bpm));
      const n = Number(v);
      if (v && n >= 30 && n <= 300) void app.setBpm(n);
    };
    const click = btn('seg-btn', 'CLICK', 'Metronom');
    click.onclick = () => {
      app.project.metronome = !app.project.metronome;
      app.engine.setMetronome(app.project);
      app.changed();
    };
    const countIn = btn('seg-btn opt-narrow', '1-2-3-4', 'Vorzähler vor der Aufnahme');
    countIn.onclick = () => ((app.project.countIn = !app.project.countIn), app.changed());
    tempo.append(this.bpm, click, countIn);

    const menu = btn('seg-btn icon menu-btn', ICONS.menu, 'Session-Menü');
    menu.onclick = actions.menu;

    this.status = document.createElement('div');
    this.status.className = 'status';

    const row = document.createElement('div');
    row.className = 'topbar-row';
    row.append(views, hist, tools, transport, counter, tempo, menu);
    this.el.append(row, this.status);
    this.refs = { vEdit, vMix, vRec, vMst, tGrab, tSel, tGrid, play, rec, click, countIn, stop, undo, redo };
  }

  /** Nur die Statuszeile setzen (Fehlermeldung, ohne die Leiste neu aufzubauen) */
  showStatus(text: string): void {
    this.status.textContent = text;
  }

  private setView(v: View): void {
    this.app.ui.view = v;
    this.app.emit(true);
  }

  render(): void {
    const { ui, project, engine } = this.app;
    const r = this.refs;
    r.vEdit.classList.toggle('on', ui.view === 'edit');
    r.vMix.classList.toggle('on', ui.view === 'mix');
    r.vRec.classList.toggle('on', ui.view === 'rec');
    r.vMst.classList.toggle('on', this.actions.consoleOpen());
    r.tGrab.classList.toggle('on', ui.tool === 'grab');
    r.tSel.classList.toggle('on', ui.tool === 'select');
    r.tGrid.classList.toggle('on', ui.grid);
    r.tGrid.textContent = ui.grid ? 'GRID' : 'SLIP';
    r.undo.disabled = !this.app.canUndo;
    r.redo.disabled = !this.app.canRedo;
    r.play.classList.toggle('on', engine.playing);
    r.rec.classList.toggle('on', engine.recording);
    r.rec.classList.toggle('armed', project.tracks.some((t) => t.armed));
    r.rec.classList.toggle('punch', this.app.punchRange !== null);
    const loopIcon = project.loopOn && project.loop !== null;
    if (r.play.dataset.loop !== String(loopIcon)) {
      r.play.dataset.loop = String(loopIcon);
      r.play.innerHTML = loopIcon ? ICONS.playLoop : ICONS.play;
      r.play.title = loopIcon ? 'Play (Loop)' : 'Play';
    }
    r.click.classList.toggle('on', project.metronome);
    r.countIn.classList.toggle('on', project.countIn);
    this.bpm.innerHTML = `<small>BPM</small> ${project.bpm}`;
    this.status.textContent = this.app.status;
    this.el.classList.toggle('view-mix', ui.view !== 'edit');
  }

  /** Zähler pro Frame aktualisieren */
  tick(): void {
    const { project } = this.app;
    const t = this.app.position;
    const beatLen = 60 / project.bpm;
    const abs = Math.max(0, t) / beatLen;
    const bar = Math.floor(abs / project.beatsPerBar) + 1;
    const beat = Math.floor(abs % project.beatsPerBar) + 1;
    const ticks = Math.floor((abs % 1) * 960);
    const main = `${String(bar).padStart(3, ' ')}|${beat}|${String(ticks).padStart(3, '0')}`;
    const tt = Math.max(0, t);
    const sub = `${Math.floor(tt / 60)}:${(tt % 60).toFixed(3).padStart(6, '0')}`;
    setText(this.counterMain, main);
    setText(this.counterSub, sub);
  }
}
