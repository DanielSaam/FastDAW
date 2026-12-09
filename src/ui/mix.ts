// Mix-Fenster: Kanalzüge im Look einer analogen Studiokonsole.
import type { App } from '../app';
import type { Track } from '../model';
import { Fader, Knob, VuMeter, formatDb, formatPan } from './controls';
import { CompModule, CompPanel } from './comp';
import { EqModule, EqPanel } from './eq';
import { FxModule, MASTER_RACK } from './fx';
import { MasterModules, MasterPanel, PeakRmsMeter } from './master';
import { DELETE, renameDialog } from './rename';
import { confirmRemoveTrack } from './confirm';

interface Strip {
  track: Track;
  el: HTMLElement;
  fader: Fader;
  knob: Knob;
  vu: VuMeter;
  eq: EqModule;
  dyn: CompModule;
  fx: FxModule;
  /** Zeile mit dem zweiten Modul im Signalweg und der FX-Taste daneben */
  procRow: HTMLElement;
  dbLcd: HTMLElement;
  panLcd: HTMLElement;
  rec: HTMLButtonElement;
  solo: HTMLButtonElement;
  mute: HTMLButtonElement;
  name: HTMLInputElement;
}

function screw(): string {
  // Kreuzschlitz in zufälliger Drehung, wie echt verschraubte Module
  return `<span class="screw" style="--r:${Math.floor(Math.random() * 180)}deg"></span>`;
}

function button(cls: string, label: string): HTMLButtonElement {
  const b = document.createElement('button');
  b.className = `hw-btn ${cls}`;
  b.innerHTML = `<span>${label}</span>`;
  return b;
}

export class MixWindow {
  readonly el: HTMLElement;
  private strips: Strip[] = [];
  private stripsEl: HTMLElement;
  private masterVu: [VuMeter, VuMeter];
  private masterFader: Fader;
  private masterLcd: HTMLElement;
  private masterMods: MasterModules;
  private masterFx: FxModule;
  private peakMeter: PeakRmsMeter;
  /** Große Ansicht der Master-Sektion */
  readonly masterPanel: MasterPanel;
  private key = '';
  private addBtn: HTMLButtonElement;
  /** Kanalzüge, die gerade im sichtbaren Bereich liegen: nur deren Meter werden gezeichnet */
  private visible = new Set<Element>();
  private observer: IntersectionObserver;
  private scrollToEnd = false;
  /** Große EQ-Ansicht für einen Kanal */
  readonly eqPanel: EqPanel;
  /** Große Dynamics-Ansicht für einen Kanal */
  readonly compPanel: CompPanel;
  /** Öffnet das FX-Rack einer Spur (liegt außerhalb des Mixers, damit es auch im Edit-Fenster geht) */
  onFx: (trackId: string) => void = () => {};

  constructor(private app: App) {
    this.el = document.createElement('div');
    this.el.className = 'mix-window';
    this.stripsEl = document.createElement('div');
    this.stripsEl.className = 'console-strips';

    // Master-Sektion
    const master = document.createElement('div');
    master.className = 'strip strip-master';
    this.masterVu = [new VuMeter('L'), new VuMeter('R')];
    this.masterFader = new Fader({ master: true });
    this.masterLcd = document.createElement('div');
    this.masterLcd.className = 'lcd lcd-small';
    master.innerHTML = `${screw()}${screw()}<div class="strip-color" style="--c:#ddd"></div>
      <div class="io-label">MAIN OUT 1-2</div>`;
    const vus = document.createElement('div');
    vus.className = 'vu-pair';
    vus.append(this.masterVu[0].el, this.masterVu[1].el);

    // Master-Stufen in Signalfluss-Reihenfolge von oben nach unten, rechts Fader und Peak/RMS-Meter
    this.masterPanel = new MasterPanel(app);
    this.masterMods = new MasterModules(() => this.masterPanel.open(), () => app.toggleMono());
    this.masterFx = new FxModule(() => this.onFx(MASTER_RACK));
    this.masterPanel.onFx = () => this.onFx(MASTER_RACK);
    const procs = document.createElement('div');
    procs.className = 'master-procs';
    const fxRow = document.createElement('div');
    fxRow.className = 'proc-row';
    fxRow.append(this.masterFx.el, this.masterMods.mono);
    procs.append(this.masterMods.comp, fxRow, this.masterMods.width, this.masterMods.limit);
    this.peakMeter = new PeakRmsMeter();
    const fwrap = document.createElement('div');
    fwrap.className = 'fader-section';
    fwrap.append(this.masterFader.el, this.peakMeter.el);
    const right = document.createElement('div');
    right.className = 'master-out';
    right.append(this.masterLcd, fwrap);
    const body = document.createElement('div');
    body.className = 'master-body';
    body.append(procs, right);
    const plate = document.createElement('div');
    plate.className = 'scribble master-plate';
    plate.textContent = 'MASTER';
    master.append(vus, body, plate);
    this.masterFader.onChange = (db) => {
      app.project.masterDb = db;
      this.masterLcd.textContent = formatDb(db);
      app.changed();
    };

    const bed = document.createElement('div');
    bed.className = 'console-bed';
    bed.append(this.stripsEl, master);
    this.observer = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) this.visible.add(e.target);
          else this.visible.delete(e.target);
        }
      },
      { root: bed },
    );

    // Leerer Einschub am Ende der Kanalzüge: antippen legt einen neuen Kanal an
    this.addBtn = document.createElement('button');
    this.addBtn.className = 'strip-add';
    this.addBtn.title = 'Neue Spur';
    this.addBtn.setAttribute('aria-label', 'Neue Spur');
    this.addBtn.innerHTML = '<b>+</b><span>KANAL</span>';
    this.addBtn.onclick = () => {
      // Flag vorher setzen: addTrack rendert sofort neu
      this.scrollToEnd = true;
      if (!app.addTrack()) this.scrollToEnd = false;
    };
    const brand = document.createElement('div');
    brand.className = 'console-brand';
    brand.innerHTML = '<span>FASTDAW</span><small>SERIES 8 · CONSOLE</small>';
    this.eqPanel = new EqPanel(app);
    this.compPanel = new CompPanel(app);
    this.el.append(brand, bed, this.eqPanel.el, this.compPanel.el, this.masterPanel.el);
  }

  render(): void {
    const p = this.app.project;
    const key = p.tracks.map((t) => t.id).join(',');
    if (key !== this.key) {
      this.key = key;
      this.stripsEl.innerHTML = '';
      this.observer.disconnect();
      this.visible.clear();
      this.strips = p.tracks.map((t, i) => this.buildStrip(t, i));
      for (const s of this.strips) {
        this.stripsEl.append(s.el);
        this.observer.observe(s.el);
      }
      this.stripsEl.append(this.addBtn);
      if (this.scrollToEnd) {
        this.scrollToEnd = false;
        // Ganz nach rechts: der neue Kanal steht dann direkt links neben dem Master
        const bed = this.stripsEl.parentElement!;
        requestAnimationFrame(() => (bed.scrollLeft = bed.scrollWidth));
      }
    }
    for (const s of this.strips) {
      const t = p.tracks.find((x) => x.id === s.track.id)!;
      s.track = t;
      s.fader.setDb(t.volumeDb);
      s.dbLcd.textContent = formatDb(t.volumeDb);
      s.knob.set(t.pan);
      s.panLcd.textContent = formatPan(t.pan);
      s.rec.classList.toggle('on', t.armed);
      s.rec.classList.toggle('blink', t.armed && this.app.engine.recording);
      s.solo.classList.toggle('on', t.solo);
      s.mute.classList.toggle('on', t.mute);
      // Implizites Mute durch Solo anderer Spuren: Mute-Taste blinkt dezent
      s.mute.classList.toggle('implicit', !t.mute && !t.solo && p.tracks.some((x) => x.solo));
      s.name.value = t.name;
      s.el.style.setProperty('--c', t.color);
      s.eq.update(t.eq);
      s.dyn.update(t.comp);
      s.fx.update(t.fx);
      // Modulreihenfolge im Kanalzug folgt dem Signalweg: PRE EQ = DYN über dem EQ. Die FX-Taste
      // sitzt neben dem zweiten Modul, denn das Rack kommt hinter EQ und DYN.
      const [first, second] = t.comp.preEq ? [s.dyn.el, s.eq.el] : [s.eq.el, s.dyn.el];
      if (s.procRow.firstElementChild !== second) {
        s.procRow.prepend(second);
        s.procRow.before(first);
      }
    }
    this.eqPanel.render();
    this.compPanel.render();
    this.masterPanel.render();
    this.masterMods.update(p.master, this.app.engine.mono);
    this.masterFx.update(p.master.fx);
    this.masterFader.setDb(p.masterDb);
    this.masterLcd.textContent = formatDb(p.masterDb);
  }

  private buildStrip(track: Track, index: number): Strip {
    const app = this.app;
    const el = document.createElement('div');
    el.className = 'strip';
    el.style.setProperty('--c', track.color);
    el.innerHTML = `${screw()}${screw()}<div class="strip-color"></div>
      <div class="io-label"><span>IN</span> MIC 1</div>
      <div class="io-label"><span>OUT</span> MAIN</div>`;

    const vu = new VuMeter();
    const eq = new EqModule(() => this.eqPanel.open(strip.track.id));
    const dyn = new CompModule(() => this.compPanel.open(strip.track.id));
    const fx = new FxModule(() => this.onFx(strip.track.id));
    const procRow = document.createElement('div');
    procRow.className = 'proc-row';
    procRow.append(dyn.el, fx.el);
    const knob = new Knob('PAN');
    const panLcd = document.createElement('div');
    panLcd.className = 'lcd lcd-small';
    const btns = document.createElement('div');
    btns.className = 'strip-buttons';
    const rec = button('btn-rec', 'REC');
    const solo = button('btn-solo', 'SOLO');
    const mute = button('btn-mute', 'MUTE');
    btns.append(rec, solo, mute);
    const fader = new Fader();
    const dbLcd = document.createElement('div');
    dbLcd.className = 'lcd lcd-small';
    const fsec = document.createElement('div');
    fsec.className = 'fader-section';
    fsec.append(fader.el);

    // Scribble-Strip: beleuchtetes LCD mit Spurnamen, antippen zum Umbenennen
    const scribble = document.createElement('div');
    scribble.className = 'scribble';
    const name = document.createElement('input');
    // Nur Anzeige: Tippen öffnet den Umbenennen-Dialog oben (Tastatur verdeckt sonst den Strip)
    name.readOnly = true;
    name.tabIndex = -1;
    name.setAttribute('aria-label', 'Spur umbenennen');
    name.value = track.name;
    scribble.append(name);
    const num = document.createElement('div');
    num.className = 'channel-num';
    num.textContent = String(index + 1);

    el.append(vu.el, eq.el, procRow, knob.el, panLcd, btns, dbLcd, fsec, scribble, num);

    const strip: Strip = { track, el, fader, knob, vu, eq, dyn, fx, procRow, dbLcd, panLcd, rec, solo, mute, name };
    fader.onChange = (db) => {
      strip.track.volumeDb = db;
      dbLcd.textContent = formatDb(db);
      app.changed();
    };
    knob.onChange = (v) => {
      strip.track.pan = v;
      panLcd.textContent = formatPan(v);
      app.changed();
    };
    rec.onclick = () => app.toggleArm(strip.track.id);
    solo.onclick = () => {
      strip.track.solo = !strip.track.solo;
      app.changed();
    };
    mute.onclick = () => {
      strip.track.mute = !strip.track.mute;
      app.changed();
    };
    name.onclick = async () => {
      const v = await renameDialog(`Kanal ${index + 1} umbenennen`, strip.track.name, { maxLength: 12, deletable: true });
      if (v === DELETE) {
        await confirmRemoveTrack(app, strip.track.id);
        return;
      }
      if (!v) return;
      strip.track.name = v;
      app.changed(true);
    };
    return strip;
  }

  /** Meter animieren (nur wenn das Fenster sichtbar ist). */
  tick(dt: number): void {
    const e = this.app.engine;
    for (const s of this.strips) {
      // Bei vielen Spuren liegen die meisten Kanalzüge außerhalb: deren Meter nicht zeichnen
      if (!this.visible.has(s.el)) continue;
      const a = s.track.armed && e.micOpen ? e.inputMeter : e.meterFor(s.track.id) ?? null;
      s.vu.update(a, dt);
      s.dyn.meter(e.gainReduction(s.track.id), dt);
    }
    this.compPanel.tick(dt);
    this.masterVu[0].update(e.masterMeters[0], dt);
    this.masterVu[1].update(e.masterMeters[1], dt);
    this.peakMeter.update(e.masterMeters, dt);
    this.masterMods.meter(e.bus.compGr, e.bus.limitGr, dt);
    this.masterPanel.tick(dt);
  }
}
