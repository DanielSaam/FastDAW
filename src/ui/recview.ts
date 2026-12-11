// Aufnahme-Ansicht im Hochformat: Spur wählen, großes VU, Takes, große Aufnahmetaste im
// Daumenbereich. Gedacht für Gesang mit dem Handy in einer Hand.
import type { App } from '../app';
import type { Track } from '../model';
import { VuMeter, LedMeter, setText } from './controls';
import { popupMenu } from './menu';
import { shownTracks } from '../model';
import { monitorTag } from '../monitoring';

const ICON_STOP = '<svg viewBox="0 0 24 24"><rect x="5" y="5" width="14" height="14"/></svg>';
const ICON_UNDO = '<svg viewBox="0 0 24 24"><path d="M9 4L3 10l6 6v-4h5a4 4 0 010 8h-3v3h3a7 7 0 000-14H9z"/></svg>';

function fmtTime(t: number): string {
  const s = Math.max(0, t);
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(2).padStart(5, '0')}`;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

export class RecView {
  readonly el: HTMLElement;
  private vu = new VuMeter();
  private leds = new LedMeter();
  private trackBtn: HTMLButtonElement;
  private input: HTMLElement;
  private time: HTMLElement;
  private timeLabel: HTMLElement;
  private takes: HTMLElement;
  private recBtn: HTMLButtonElement;
  private opts: Record<'loop' | 'punch' | 'countIn' | 'click', HTMLButtonElement>;
  /** Position beim Start der laufenden Aufnahme (für die Take-Uhr) */
  private recStart: number | null = null;
  private takesKey = '';

  constructor(private app: App) {
    this.el = document.createElement('div');
    this.el.className = 'rec-view';
    this.el.innerHTML = `
      <div class="console-brand"><span>FASTDAW</span><small>AUFNAHME</small></div>
      <div class="rv-body">
        <div class="rv-track">
          <span class="rv-lbl">SPUR</span>
          <div class="scribble"><button class="scribble-name rv-track-btn" aria-label="Aufnahmespur wählen"></button></div>
          <div class="io-label rv-input"></div>
        </div>
        <div class="rv-meters"></div>
        <div class="lcd rv-time"><small></small><b></b></div>
        <div class="rv-opts">
          <button class="rc-btn rv-green" data-opt="loop">LOOP</button>
          <button class="rc-btn rv-red" data-opt="punch">PUNCH</button>
          <button class="rc-btn rv-amber" data-opt="countIn">1-2-3-4</button>
          <button class="rc-btn rv-amber" data-opt="click">CLICK</button>
        </div>
        <div class="rv-takes"></div>
        <div class="rv-pad">
          <button class="rv-side" data-act="stop">${ICON_STOP}<span>STOP</span></button>
          <button class="rv-big" data-act="rec" aria-label="Aufnahme"><i></i></button>
          <button class="rv-side" data-act="undo">${ICON_UNDO}<span>RÜCK-<br>GÄNGIG</span></button>
        </div>
      </div>`;
    const q = <T extends HTMLElement>(sel: string) => this.el.querySelector<T>(sel)!;
    this.trackBtn = q('.rv-track-btn');
    this.input = q('.rv-input');
    this.input.title = 'Mithören an/aus: Eingang durch EQ, Kompressor und FX hören';
    this.input.addEventListener('click', () => {
      if (this.armed && !this.app.engine.recording) this.app.toggleMonitor();
    });
    this.time = q('.rv-time b');
    this.timeLabel = q('.rv-time small');
    this.takes = q('.rv-takes');
    this.recBtn = q('.rv-big');
    this.leds.el.classList.add('rv-leds');
    q('.rv-meters').append(this.vu.el, this.leds.el);
    this.opts = {
      loop: q('[data-opt=loop]'),
      punch: q('[data-opt=punch]'),
      countIn: q('[data-opt=countIn]'),
      click: q('[data-opt=click]'),
    };
    this.opts.loop.onclick = () => app.toggleLoop();
    this.opts.punch.onclick = () => app.togglePunch();
    this.opts.countIn.onclick = () => ((app.project.countIn = !app.project.countIn), app.changed());
    this.opts.click.onclick = () => {
      app.project.metronome = !app.project.metronome;
      app.engine.setMetronome(app.project);
      app.changed();
    };
    q<HTMLButtonElement>('[data-act=stop]').onclick = () => void app.stop();
    q<HTMLButtonElement>('[data-act=undo]').onclick = () => app.undo();
    this.recBtn.onclick = () => void app.toggleRecord();
    this.trackBtn.onclick = () => void this.chooseTrack();
    this.takes.addEventListener('click', (e) => {
      const row = (e.target as HTMLElement).closest<HTMLElement>('[data-at]');
      if (row && !app.engine.recording) app.locate(Number(row.dataset.at));
    });
  }

  private get armed(): Track | undefined {
    return this.app.project.tracks.find((t) => t.armed);
  }

  /** Aufnahmespur wählen: schaltet sie scharf (öffnet das Mikrofon) */
  private async chooseTrack(): Promise<void> {
    if (this.app.engine.recording) return;
    const tracks = shownTracks(this.app.project).filter((t) => t.kind !== 'folder');
    const armed = this.armed;
    const pick = await popupMenu(
      this.trackBtn,
      tracks.map((t) => ({ label: t.name, value: t.id, checked: t.id === armed?.id })),
      'AUFNEHMEN AUF',
    );
    if (pick && pick !== armed?.id) this.app.toggleArm(pick);
  }

  render(): void {
    const { project, engine } = this.app;
    const armed = this.armed;
    this.trackBtn.textContent = armed ? `${armed.name} ▾` : 'Spur wählen ▾';
    this.trackBtn.classList.toggle('rv-none', !armed);
    this.el.style.setProperty('--c', armed?.color ?? '#888');
    this.input.innerHTML = `<span>IN</span> ${armed?.instrument ? 'MIDI' : armed?.stereo ? 'MIC 1-2' : 'MIC 1'}${armed && !armed.instrument ? monitorTag(engine.monitorMode) : ''}`;
    this.vu.setStereo(!!armed?.stereo);
    this.leds.setStereo(!!armed?.stereo);
    this.opts.loop.classList.toggle('on', project.loopOn && project.loop !== null);
    this.opts.punch.classList.toggle('on', project.punch);
    this.opts.countIn.classList.toggle('on', project.countIn);
    this.opts.click.classList.toggle('on', project.metronome);
    this.recBtn.classList.toggle('on', engine.recording);
    this.recBtn.classList.toggle('armed', !!armed);
    this.renderTakes(armed);
  }

  /** Takes der Loop-Aufnahme, sonst die Clips der Spur (neueste oben) */
  private renderTakes(t: Track | undefined): void {
    const takes = t ? (t.takes.length ? t.takes.map((x) => ({ name: `Take ${x.n}`, tag: `T${x.n}`, start: x.start, dur: x.duration })) : t.clips.map((c) => ({ name: c.name, tag: '', start: c.start, dur: c.duration }))) : [];
    const key = `${t?.id}|${takes.map((x) => `${x.name}${x.start}${x.dur}`).join(',')}|${this.app.engine.recording}`;
    if (key === this.takesKey) return;
    this.takesKey = key;
    const head = t?.takes.length ? 'TAKES (LOOP-AUFNAHME)' : 'AUFNAHMEN AUF DIESER SPUR';
    const rows = takes
      .slice()
      .reverse()
      .map((x) => `<button class="rv-take" data-at="${x.start}">${x.tag ? `<b>${x.tag}</b>` : ''}<span>${escapeHtml(x.name)}</span><i>${fmtTime(x.dur)}</i></button>`)
      .join('');
    const live = this.app.engine.recording ? '<div class="rv-take rv-live"><b>●</b><span>nimmt auf …</span></div>' : '';
    this.takes.innerHTML = `<div class="rv-takes-head">${head}</div>${live}${rows || (live ? '' : `<div class="rv-empty">${t ? 'Noch nichts aufgenommen' : 'Oben eine Spur wählen'}</div>`)}`;
  }

  tick(dt: number): void {
    const e = this.app.engine;
    const armed = this.armed;
    const meters = armed && e.micOpen ? e.inputMeters() : null;
    this.vu.update(meters, dt);
    this.leds.update(meters, dt);
    const pos = this.app.position;
    if (e.recording) {
      this.recStart ??= pos;
      setText(this.timeLabel, 'AUFNAHME LÄUFT');
      setText(this.time, fmtTime(pos - this.recStart));
    } else {
      this.recStart = null;
      setText(this.timeLabel, armed ? (e.micOpen ? 'BEREIT' : 'MIKROFON AUS') : 'KEINE SPUR');
      setText(this.time, fmtTime(pos));
    }
    this.el.classList.toggle('rv-recording', e.recording);
  }
}

/** Text nur bei Änderung setzen (sonst Stil- und Layout-Arbeit in jedem Bild) */
