// Mix-Fenster: Kanalzüge im Look einer analogen Studiokonsole.
import type { App } from '../app';
import { AUX_COLORS, AUX_COUNT, AUX_LETTERS, type AuxReturn, SEND_MIN, formatSend, returnActive, sendFromNorm, sendToNorm } from '../auxsend';
import { activeUnits, fxDef } from '../fx/registry';
import { type Track, outputOf, shownTracks, soloActive, soloed } from '../model';
import { startReorder } from './reorder';
import { groupMenu } from './groups';
import { chooseNewTrack, trackMenu } from './trackmenu';
import { Fader, Knob, RotaryKnob, VuMeter, formatDb, formatPan } from './controls';
import { CompModule, CompPanel } from './comp';
import { EqModule, EqPanel } from './eq';
import { FxModule, MASTER_RACK, auxRackId } from './fx';
import { MasterModules, PeakRmsMeter } from './master';
import { DELETE, renameDialog } from './rename';
import { AUTO_MODE_LABEL, AUTO_PARAMS, SEND_PARAMS, autoOn } from '../automation';
import { chooseMode } from './automation';
import { MIX_SECTIONS, MIX_SECTION_LABEL, type MixSection, type MixView, abbreviateName, loadMixView, saveMixView, toggleSection } from '../mixview';
import { popupMenu } from './menu';
import { trace } from './touchlog';
import { isPortrait } from './portrait';
import { monitorTag } from '../monitoring';

/** So viele Zeichen passen in den schmalen Scribble-Strip */
const NARROW_NAME = 6;
/** Automationsmodus in schmalen Kanalzügen, wie die Kürzel in Pro Tools' Narrow Mix */
const AUTO_SHORT: Record<string, string> = { off: 'OFF', read: 'RD', touch: 'TCH', latch: 'LCH', write: 'WR' };

/** So lange auf den Scribble-Strip drücken, bis der Kanalzug sich verschieben lässt */
const LONG_PRESS_MS = 450;

interface Strip {
  track: Track;
  el: HTMLElement;
  fader: Fader;
  knob: Knob;
  sends: SendKnob[];
  /** Send, dessen Knopf gerade angefasst ist: Sein Pegel steht solange im LCD unter den Knöpfen */
  touchedSend: number | null;
  vu: VuMeter;
  eq: EqModule;
  dyn: CompModule;
  fx: FxModule;
  /** Zeile mit dem zweiten Modul im Signalweg und der FX-Taste daneben */
  procRow: HTMLElement;
  dbLcd: HTMLElement;
  panLcd: HTMLElement;
  /** Reihe mit Sends und Pan; im Narrow Mix sitzt die Pan-Anzeige mit darin */
  knobRow: HTMLElement;
  rec: HTMLButtonElement;
  solo: HTMLButtonElement;
  mute: HTMLButtonElement;
  /** Automationsmodus (READ, TOUCH, …) links neben der dB-Anzeige */
  auto: HTMLButtonElement;
  name: HTMLButtonElement;
  /** Eingangsschild (MIC 1 bzw. MIC 1-2) */
  input: HTMLElement;
  /** Ausgangsschild (MAIN bzw. Routing-Ordner) */
  output: HTMLElement;
  /** Gruppenbuchstabe oben auf dem Kanalzug */
  grp: HTMLButtonElement;
  /** Zuletzt angezeigte Werte, damit die Wiedergabe nur bei Änderung ins DOM schreibt */
  shown: { vol: number; pan: number; mute: boolean | null; panText: string; sends: number[] };
}

function screw(): string {
  // Kreuzschlitz in zufälliger Drehung, wie echt verschraubte Module
  return `<span class="screw" style="--r:${Math.floor(Math.random() * 180)}deg"></span>`;
}

/** Aux-Send im Kanalzug: kleiner Knopf in der Farbe des Wegs, darunter die PRE-Taste. */
class SendKnob {
  readonly el: HTMLElement;
  readonly knob: RotaryKnob;
  readonly pre: HTMLButtonElement;

  constructor(index: number) {
    this.el = document.createElement('div');
    this.el.className = 'send';
    this.knob = new RotaryKnob({ label: '', color: AUX_COLORS[index], size: 'sm', def: 0 });
    this.pre = document.createElement('button');
    this.pre.className = 'send-pre';
    this.pre.innerHTML = `<b>${AUX_LETTERS[index]}</b><span>PRE</span>`;
    this.pre.setAttribute('aria-label', `Send ${AUX_LETTERS[index]} vor oder hinter dem Fader abgreifen`);
    this.knob.el.setAttribute('aria-label', `Send ${AUX_LETTERS[index]}`);
    this.el.append(this.knob.el, this.pre);
  }
}

interface ReturnStrip {
  el: HTMLElement;
  vu: VuMeter;
  fader: Fader;
  dbLcd: HTMLElement;
  mute: HTMLButtonElement;
  module: HTMLButtonElement;
  name: HTMLButtonElement;
  key: string;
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
  private returns: ReturnStrip[] = [];
  private stripsEl: HTMLElement;
  private masterVu: [VuMeter, VuMeter];
  private masterFader: Fader;
  private masterLcd: HTMLElement;
  private masterMods: MasterModules;
  private masterFx: FxModule;
  private peakMeter: PeakRmsMeter;
  /** Öffnet die Mastering-Konsole (große Ansicht der Master-Sektion) */
  onConsole: () => void = () => {};
  private key = '';
  private addBtn: HTMLButtonElement;
  /** Kanalzüge, die gerade im sichtbaren Bereich liegen: nur deren Meter werden gezeichnet */
  private visible = new Set<Element>();
  private observer: IntersectionObserver;
  private fullObserver: IntersectionObserver;
  private fullyVisible = new Set<Element>();
  private railBtns: { el: HTMLElement; btn: HTMLButtonElement }[] = [];
  private bankView!: HTMLButtonElement;
  private scrollToEnd = false;
  /** Große EQ-Ansicht für einen Kanal */
  readonly eqPanel: EqPanel;
  /** Große Dynamics-Ansicht für einen Kanal */
  readonly compPanel: CompPanel;
  /** Öffnet das FX-Rack einer Spur (liegt außerhalb des Mixers, damit es auch im Edit-Fenster geht) */
  onFx: (trackId: string) => void = () => {};
  /** Mixer-Ansicht (Narrow Mix, ausgeblendete Sektionen); gilt für alle Sessions */
  private view: MixView = loadMixView();
  private narrowBtn: HTMLButtonElement;
  private viewBtn: HTMLButtonElement;
  /** Hochformat: Bank-Leiste unten (blättern, Kanal anspringen, 1/4 Kanäle, VIEW) */
  private bank: HTMLElement;
  private rail: HTMLElement;
  private oneBtn: HTMLButtonElement;
  private bed: HTMLElement;
  /** Ändert sich, wenn Kanalzüge ins Bild kommen oder es verlassen (Bank-Leiste nachführen) */
  private visibleVersion = 0;
  private railVersion = -1;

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
    this.masterMods = new MasterModules(() => this.onConsole(), () => app.toggleMono());
    this.masterFx = new FxModule(() => this.onFx(MASTER_RACK));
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
    const plate = document.createElement('button');
    plate.className = 'scribble master-plate';
    plate.textContent = 'MASTER';
    plate.title = 'Mastering-Konsole öffnen';
    plate.onclick = () => this.onConsole();
    master.append(vus, body, plate);
    this.masterFader.onChange = (db) => {
      app.project.masterDb = db;
      this.masterLcd.textContent = formatDb(db);
      app.changed();
    };

    // AUX-Returns stehen wie an der Konsole zwischen den Kanälen und der Summe
    const returnsEl = document.createElement('div');
    returnsEl.className = 'console-returns';
    this.returns = Array.from({ length: AUX_COUNT }, (_, i) => this.buildReturn(i));
    returnsEl.append(...this.returns.map((r) => r.el));

    // Seitenwange links wie an einer großen Konsole; trägt die Tasten für die Mixer-Ansicht
    const cheek = document.createElement('div');
    cheek.className = 'console-cheek';
    this.narrowBtn = document.createElement('button');
    this.narrowBtn.className = 'cheek-btn cheek-narrow';
    this.narrowBtn.innerHTML = '<i class="led"></i><span>NARROW</span>';
    this.narrowBtn.title = 'Schmale Kanalzüge (Strg+Alt+M)';
    this.narrowBtn.setAttribute('aria-label', 'Schmale Kanalzüge');
    this.narrowBtn.onclick = () => this.toggleNarrow();
    this.viewBtn = document.createElement('button');
    this.viewBtn.className = 'cheek-btn cheek-view';
    this.viewBtn.innerHTML = '<i class="led"></i><span>VIEW</span>';
    this.viewBtn.title = 'Sektionen der Kanalzüge ein- und ausblenden';
    this.viewBtn.setAttribute('aria-label', 'Mixer-Ansicht');
    this.viewBtn.onclick = () => void this.viewMenu();
    cheek.append(this.narrowBtn, this.viewBtn);

    const bed = document.createElement('div');
    bed.className = 'console-bed';
    bed.append(cheek, this.stripsEl, returnsEl, master);
    this.observer = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) this.visible.add(e.target);
          else this.visible.delete(e.target);
        }
        this.visibleVersion++;
      },
      { root: bed },
    );
    this.bed = bed;
    // Kanal ganz im Bild (für die Bank-Leiste); das Meter-Sparen oben braucht auch teilweise sichtbare
    this.fullObserver = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.intersectionRatio > 0.6) this.fullyVisible.add(e.target);
          else this.fullyVisible.delete(e.target);
        }
        this.visibleVersion++;
      },
      { root: bed, threshold: [0, 0.6, 1] },
    );
    this.fullObserver.observe(master);
    for (const r of this.returns) this.fullObserver.observe(r.el);

    // Bank-Leiste (nur Hochformat): wie die BANK-Tasten einer Controller-Konsole
    this.bank = document.createElement('div');
    this.bank.className = 'mix-bank';
    const page = (dir: number) => () => bed.scrollBy({ left: dir * bed.clientWidth, behavior: 'smooth' });
    const prev = document.createElement('button');
    prev.className = 'bank-btn';
    prev.innerHTML = '◀<small>BANK</small>';
    prev.setAttribute('aria-label', 'Vorige Kanäle');
    prev.onclick = page(-1);
    const next = document.createElement('button');
    next.className = 'bank-btn';
    next.innerHTML = '▶<small>BANK</small>';
    next.setAttribute('aria-label', 'Nächste Kanäle');
    next.onclick = page(1);
    this.rail = document.createElement('div');
    this.rail.className = 'bank-rail';
    this.oneBtn = document.createElement('button');
    this.oneBtn.className = 'bank-btn bank-one';
    this.oneBtn.setAttribute('aria-label', 'Ein Kanal groß oder vier Kanäle');
    this.oneBtn.onclick = () => this.toggleOne();
    const view = document.createElement('button');
    view.className = 'bank-btn bank-view';
    view.innerHTML = '<i class="led"></i><small>VIEW</small>';
    view.setAttribute('aria-label', 'Mixer-Ansicht');
    view.onclick = () => void this.viewMenu(view);
    this.bankView = view;
    this.bank.append(prev, this.rail, next, this.oneBtn, view);

    // Leerer Einschub am Ende der Kanalzüge: antippen legt einen neuen Kanal an
    this.addBtn = document.createElement('button');
    this.addBtn.className = 'strip-add';
    this.addBtn.title = 'Neue Spur';
    this.addBtn.setAttribute('aria-label', 'Neue Spur');
    this.addBtn.innerHTML = '<b>+</b><span>KANAL</span>';
    this.addBtn.onclick = async () => {
      // Flag vorher setzen: addTrack rendert sofort neu
      this.scrollToEnd = true;
      if (!(await chooseNewTrack(app, this.addBtn))) this.scrollToEnd = false;
    };
    const brand = document.createElement('div');
    brand.className = 'console-brand';
    brand.innerHTML = '<span>FASTDAW</span><small>SERIES 8 · CONSOLE</small>';
    this.eqPanel = new EqPanel(app);
    this.compPanel = new CompPanel(app);
    this.el.append(brand, bed, this.bank, this.eqPanel.el, this.compPanel.el);
    this.applyView();
  }

  get narrow(): boolean {
    return this.view.narrow;
  }

  /** Narrow Mix ein/aus (wie Strg+Alt+M in Pro Tools). */
  toggleNarrow(): void {
    this.setView({ ...this.view, narrow: !this.view.narrow });
    this.app.setStatus(this.view.narrow ? 'Narrow Mix: schmale Kanalzüge' : 'Normale Kanalzüge');
  }

  private setView(v: MixView): void {
    // Linken Rand halten: Narrow Mix soll nicht an eine ganz andere Stelle springen
    const bed = this.stripsEl.parentElement!;
    const ratio = bed.scrollWidth > bed.clientWidth ? bed.scrollLeft / (bed.scrollWidth - bed.clientWidth) : 0;
    this.view = v;
    saveMixView(v);
    this.applyView();
    this.render();
    requestAnimationFrame(() => (bed.scrollLeft = ratio * Math.max(0, bed.scrollWidth - bed.clientWidth)));
  }

  private hides(s: MixSection): boolean {
    return this.view.hidden.includes(s);
  }

  /** Hochformat: ein Kanalzug groß (Kanal-Detail) oder vier nebeneinander. Bleibt beim gleichen Kanal. */
  toggleOne(): void {
    const first = this.firstVisible();
    this.view = { ...this.view, one: !this.view.one };
    saveMixView(this.view);
    this.applyView();
    this.render();
    if (first) requestAnimationFrame(() => this.showStrip(first, 'auto'));
  }

  /** Bank-Leiste: ein Knopf je Kanalzug, dazu Returns und Master */
  private buildRail(): void {
    this.rail.innerHTML = '';
    const add = (el: HTMLElement, label: string, color: string, cls = '') => {
      const b = document.createElement('button');
      b.className = 'rail-ch' + cls;
      b.style.setProperty('--c', color);
      b.textContent = label;
      b.onclick = () => this.showStrip(el, 'smooth');
      this.rail.append(b);
      return b;
    };
    this.railBtns = [
      ...this.strips.map((s, i) => ({ el: s.el, btn: add(s.el, String(i + 1), s.track.color) })),
      ...this.returns.map((r, i) => ({ el: r.el, btn: add(r.el, AUX_LETTERS[i], '#8b8f96', ' rail-ret') })),
      { el: this.bed.lastElementChild as HTMLElement, btn: add(this.bed.lastElementChild as HTMLElement, 'M', '#f0ead8', ' rail-master') },
    ];
    this.railVersion = -1;
  }

  /** Bank-Leiste: sichtbare Kanäle hervorheben, den ersten davon in der Leiste zeigen */
  private updateRail(): void {
    if (this.railVersion === this.visibleVersion) return;
    this.railVersion = this.visibleVersion;
    let first: HTMLElement | null = null;
    for (const r of this.railBtns) {
      const on = this.fullyVisible.has(r.el);
      r.btn.classList.toggle('on', on);
      if (on && !first) first = r.btn;
    }
    if (first) {
      const rail = this.rail;
      const x = first.offsetLeft - rail.offsetLeft;
      if (x < rail.scrollLeft || x > rail.scrollLeft + rail.clientWidth - first.offsetWidth * 4) rail.scrollTo({ left: x - 2 });
    }
  }

  /** Erster (ganz) sichtbarer Kanalzug von links */
  private firstVisible(): HTMLElement | null {
    const all = [...this.strips.map((s) => s.el), ...this.returns.map((r) => r.el), this.bed.lastElementChild as HTMLElement];
    return all.find((el) => this.fullyVisible.has(el)) ?? null;
  }

  private showStrip(el: HTMLElement, behavior: ScrollBehavior): void {
    const bed = this.bed;
    bed.scrollTo({ left: el.getBoundingClientRect().left - bed.getBoundingClientRect().left + bed.scrollLeft - 2, behavior });
  }

  private applyView(): void {
    this.el.classList.toggle('mv-narrow', this.view.narrow);
    this.el.classList.toggle('mv-one', this.view.one);
    this.oneBtn.innerHTML = this.view.one ? '<b>4</b><small>KANÄLE</small>' : '<b>1</b><small>KANAL</small>';
    this.bankView.classList.toggle('on', this.view.hidden.length > 0 || this.view.narrow);
    for (const s of MIX_SECTIONS) this.el.classList.toggle(`mv-no-${s}`, this.hides(s));
    this.narrowBtn.classList.toggle('on', this.view.narrow);
    this.viewBtn.classList.toggle('on', this.view.hidden.length > 0);
  }

  /** View-Menü: Narrow Mix und Sektionen. Bleibt offen, bis daneben getippt wird. */
  private async viewMenu(anchor: HTMLElement = this.viewBtn): Promise<void> {
    for (;;) {
      type Pick = MixSection | 'narrow' | 'all';
      const items = [
        { label: 'Narrow Mix', value: 'narrow' as Pick, checked: this.view.narrow },
        ...MIX_SECTIONS.map((s, i) => ({ label: MIX_SECTION_LABEL[s], value: s as Pick, checked: !this.hides(s), sep: i === 0 })),
        { label: 'Alle Sektionen zeigen', value: 'all' as Pick, sep: true, disabled: this.view.hidden.length === 0 },
      ];
      const pick = await popupMenu(anchor, items, 'MIXER-ANSICHT');
      if (pick === null) return;
      if (pick === 'narrow') this.toggleNarrow();
      else if (pick === 'all') this.setView({ ...this.view, hidden: [] });
      else this.setView(toggleSection(this.view, pick));
    }
  }

  render(): void {
    const p = this.app.project;
    // Einfache Ordner haben keinen Kanalzug; die Spuren eingeklappter Ordner sind verborgen
    const shown = shownTracks(p).filter((t) => t.kind !== 'folder' || t.bus);
    const key = shown.map((t) => `${t.id}${t.kind === 'folder' ? 'F' : ''}`).join(',') + '|' + p.tracks.length;
    if (key !== this.key) {
      this.key = key;
      this.stripsEl.innerHTML = '';
      this.observer.disconnect();
      for (const s of this.strips) this.fullObserver.unobserve(s.el);
      this.visible.clear();
      this.strips = shown.map((t, i) => this.buildStrip(t, i));
      for (const s of this.strips) {
        this.stripsEl.append(s.el);
        this.observer.observe(s.el);
        this.fullObserver.observe(s.el);
      }
      this.buildRail();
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
      s.shown = { vol: NaN, pan: NaN, mute: null, panText: '', sends: [] };
      this.showLive(s);
      s.sends.forEach((k, i) => k.pre.classList.toggle('on', t.sends[i].pre));
      const bus = t.kind === 'folder';
      s.el.classList.toggle('strip-bus', bus);
      // Ausgang: nächster Routing-Ordner (auch über einfache Ordner und Ebenen hinweg), sonst MAIN
      const outId = outputOf(p, t);
      const parent = outId ? p.tracks.find((x) => x.id === outId) : undefined;
      s.el.classList.toggle('in-bus', !!parent);
      if (parent) s.el.style.setProperty('--fc', parent.color);
      s.output.innerHTML = `<span>OUT</span> ${parent ? escapeHtml(parent.name) : 'MAIN'}`;
      const g = this.app.group(t.groupId);
      s.grp.hidden = !g;
      if (g) {
        s.grp.textContent = this.app.groupLetter(t);
        s.grp.classList.toggle('off', !g.on);
        s.grp.title = `Gruppe ${g.name}${g.on ? '' : ' (aus)'}`;
      }
      s.rec.disabled = bus;
      s.rec.classList.toggle('btn-bustag', bus);
      const narrow = this.view.narrow;
      s.rec.querySelector('span')!.textContent = narrow ? (bus ? 'B' : 'R') : bus ? 'BUS' : 'REC';
      s.solo.querySelector('span')!.textContent = narrow ? 'S' : 'SOLO';
      s.mute.querySelector('span')!.textContent = narrow ? 'M' : 'MUTE';
      s.rec.classList.toggle('on', t.armed);
      s.rec.classList.toggle('blink', t.armed && this.app.engine.recording);
      s.solo.classList.toggle('on', t.solo);
      // Implizites Mute durch Solo anderer Spuren: Mute-Taste blinkt dezent
      s.mute.classList.toggle('implicit', !s.shown.mute && !soloed(p.tracks, t) && soloActive(p.tracks));
      s.auto.textContent = (narrow ? AUTO_SHORT : AUTO_MODE_LABEL)[t.auto.mode];
      s.auto.className = `auto-btn auto-${t.auto.mode}`;
      s.auto.classList.toggle('has', AUTO_PARAMS.some((param) => t.auto[param].length > 0));
      // Schmal: Pan-Anzeige neben den Pan-Knopf statt in eine eigene Zeile darunter
      if (narrow && s.panLcd.parentElement !== s.knobRow) s.knobRow.append(s.panLcd);
      else if (!narrow && s.panLcd.parentElement === s.knobRow) s.knobRow.after(s.panLcd);
      s.name.textContent = narrow ? abbreviateName(t.name, NARROW_NAME) : t.name;
      s.name.title = t.name;
      // Stereo-Kanalzug: Eingang 1-2 wie an der Konsole, Pan-Regler ist dann die Balance
      // Mithören: an der scharfen Spur steht der Modus im Eingangsfeld (antippen schaltet um)
      const mon = t.armed && !bus ? monitorTag(this.app.engine.monitorMode) : '';
      s.input.innerHTML = `<span>IN</span> ${bus ? 'BUS' : t.stereo ? 'MIC 1-2' : 'MIC 1'}${mon}`;
      s.input.classList.toggle('io-armed', t.armed && !bus);
      s.el.classList.toggle('strip-stereo', t.stereo);
      s.vu.setStereo(t.stereo && !bus);
      s.knob.setLabel(t.stereo ? 'BAL' : 'PAN');
      s.el.style.setProperty('--c', t.color);
      this.railBtns.find((r) => r.el === s.el)?.btn.style.setProperty('--c', t.color);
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
    this.returns.forEach((r, i) => this.renderReturn(r, p.returns[i], returnActive(p.tracks, p.returns, i)));
    this.eqPanel.render();
    this.compPanel.render();
    this.masterMods.update(p.master, this.app.engine.mono);
    this.masterFx.update(p.master.fx);
    this.masterFader.setDb(p.masterDb);
    this.masterLcd.textContent = formatDb(p.masterDb);
  }

  /**
   * Fader, Pan, Sends und Mute zeigen, was gerade gilt: Wert der Automation an der Abspielposition,
   * eine laufende Schreibfahrt oder den statischen Wert. Ein angefasster Regler bleibt beim Finger.
   */
  private showLive(s: Strip): void {
    const app = this.app;
    const t = s.track;
    const vol = app.liveValue(t, 'volume');
    const pan = app.liveValue(t, 'pan');
    const mute = app.liveValue(t, 'mute') >= 0.5;
    const send = s.touchedSend;
    const sh = s.shown;
    if (vol !== sh.vol) {
      if (!s.fader.touched) s.fader.setDb(vol);
      s.dbLcd.textContent = formatDb(vol);
      sh.vol = vol;
    }
    if (pan !== sh.pan) {
      if (!s.knob.touched) s.knob.set(pan);
      sh.pan = pan;
    }
    const sendDb = SEND_PARAMS.map((sp) => app.liveValue(t, sp));
    sendDb.forEach((db, i) => {
      if (db === sh.sends[i]) return;
      const k = s.sends[i];
      if (send !== i) k.knob.set(sendToNorm(db));
      k.el.classList.toggle('open', db > SEND_MIN);
      sh.sends[i] = db;
    });
    const panText = send === null ? formatPan(pan) : `${AUX_LETTERS[send]} ${formatSend(sendDb[send])}`;
    if (panText !== sh.panText) {
      s.panLcd.textContent = panText;
      sh.panText = panText;
    }
    if (mute !== sh.mute) {
      s.mute.classList.toggle('on', mute);
      sh.mute = mute;
    }
  }

  private buildStrip(track: Track, index: number): Strip {
    const app = this.app;
    const el = document.createElement('div');
    el.className = 'strip';
    el.style.setProperty('--c', track.color);
    el.innerHTML = `${screw()}${screw()}<div class="strip-color"></div>
      <div class="io-label io-in"><span>IN</span> MIC 1</div>
      <div class="io-label io-out"><span>OUT</span> MAIN</div>`;
    const input = el.querySelector<HTMLElement>('.io-in')!;
    input.title = 'Eingang. An der scharfen Spur: Mithören an/aus (Alt+I)';
    input.onclick = () => {
      if (strip.track.armed && !app.engine.recording) app.toggleMonitor();
    };
    const output = el.querySelector<HTMLElement>('.io-out')!;
    // Gruppenbuchstabe wie ein Etikett auf dem Farbstreifen (kostet keine Höhe)
    const grp = document.createElement('button');
    grp.className = 'strip-grp';
    grp.hidden = true;
    grp.onclick = () => void groupMenu(app, grp, strip.track.id);
    el.append(grp);

    const vu = new VuMeter();
    const eq = new EqModule(() => this.eqPanel.open(strip.track.id));
    const dyn = new CompModule(() => this.compPanel.open(strip.track.id));
    const fx = new FxModule(() => this.onFx(strip.track.id));
    const procRow = document.createElement('div');
    procRow.className = 'proc-row';
    procRow.append(dyn.el, fx.el);
    const knob = new Knob('PAN');
    // Sends sitzen wie an der Konsole direkt beim Pan; bei wenig Höhe alle drei in einer Reihe
    const sends = Array.from({ length: AUX_COUNT }, (_, i) => new SendKnob(i));
    const knobRow = document.createElement('div');
    knobRow.className = 'knob-row';
    knobRow.append(...sends.map((s) => s.el), knob.el);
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
    // Automationsmodus wie in Pro Tools direkt beim Fader; teilt sich die Zeile mit der dB-Anzeige
    const auto = document.createElement('button');
    auto.className = 'auto-btn';
    auto.setAttribute('aria-label', 'Automationsmodus');
    const lcdRow = document.createElement('div');
    lcdRow.className = 'lcd-row';
    lcdRow.append(auto, dbLcd);
    const fsec = document.createElement('div');
    fsec.className = 'fader-section';
    fsec.append(fader.el);

    // Scribble-Strip: beleuchtetes LCD mit Spurnamen, antippen zum Umbenennen
    const scribble = document.createElement('div');
    scribble.className = 'scribble';
    // Nur Anzeige, kein Eingabefeld: Tippen öffnet das Spurmenü, langes Drücken sortiert um
    const name = document.createElement('button');
    name.className = 'scribble-name';
    name.tabIndex = -1;
    name.setAttribute('aria-label', 'Spurmenü');
    name.textContent = track.name;
    scribble.append(name);
    const num = document.createElement('div');
    num.className = 'channel-num';
    num.textContent = String(index + 1);

    el.append(vu.el, eq.el, procRow, knobRow, panLcd, btns, lcdRow, fsec, scribble, num);

    const strip: Strip = {
      track, el, fader, knob, sends, touchedSend: null, vu, eq, dyn, fx, procRow, dbLcd, panLcd, knobRow, rec, solo, mute, auto, name, input, output, grp,
      shown: { vol: NaN, pan: NaN, mute: null, panText: '', sends: [] },
    };
    const id = () => strip.track.id;
    fader.onChange = (db) => {
      dbLcd.textContent = formatDb(db);
      // Mix-Gruppe: die anderen Fader wandern relativ mit; schreibt eine Spur Automation, geht
      // der Wert in die Fahrt statt in den Fader
      app.setFader(id(), db, fader.touched);
    };
    fader.onTouch = (on) => {
      app.faderTouch(id(), on);
      // Losgelassen: Fader springt auf den geltenden Wert (Automation im READ-Modus)
      if (!on) app.emit();
    };
    knob.onChange = (v) => {
      panLcd.textContent = formatPan(v);
      if (app.autoInput(id(), 'pan', v)) {
        if (!knob.touched) app.autoTouch(id(), 'pan', false);
        return;
      }
      strip.track.pan = v;
      app.changed();
    };
    knob.onTouch = (on) => {
      app.autoTouch(id(), 'pan', on);
      if (!on) app.emit();
    };
    auto.onclick = () => void chooseMode(app, auto, id());
    sends.forEach((s, i) => {
      const sp = SEND_PARAMS[i];
      s.knob.onChange = (n) => {
        const db = sendFromNorm(n);
        // Schreibt die Spur gerade Automation, geht der Wert in die Fahrt statt in den Knopf
        if (app.autoInput(id(), sp, db)) {
          // Doppeltipp (0 dB) ohne Anfassen: kurzer Eingriff, danach zurück zur Linie
          if (strip.touchedSend !== i) app.autoTouch(id(), sp, false);
          return;
        }
        strip.track.sends[i].level = db;
        app.changed();
      };
      s.knob.onTouch = (active) => {
        strip.touchedSend = active ? i : strip.touchedSend === i ? null : strip.touchedSend;
        app.autoTouch(id(), sp, active);
        app.emit();
      };
      s.pre.onclick = () => {
        const send = strip.track.sends[i];
        send.pre = !send.pre;
        app.setStatus(`Send ${AUX_LETTERS[i]}: ${send.pre ? 'PRE Fader' : 'POST Fader'}`);
        app.changed();
      };
    });
    rec.onclick = () => app.toggleArm(strip.track.id);
    solo.onclick = () => app.toggleSolo(id());
    mute.onclick = () => app.toggleMute(id());
    // Scribble-Strip antippen: Spurmenü (Umbenennen, Mono/Stereo, Bounce in Place, Ausblenden, Löschen)
    // Lange auf den Scribble-Strip drücken und ziehen: Kanalzug umsortieren (auch in einen Routing-Ordner)
    let press: number | null = null;
    let dragged = false;
    name.onclick = () => {
      if (dragged) return;
      void trackMenu(app, scribble, strip.track.id);
    };
    // Android: langes Drücken würde sonst den Text im Scribble-Strip markieren bzw. ein Menü öffnen
    // und dabei den Pointer abbrechen, bevor das Umsortieren beginnt
    for (const ev of ['contextmenu', 'selectstart', 'dragstart']) scribble.addEventListener(ev, (e) => e.preventDefault());
    scribble.addEventListener('pointerdown', (e) => {
      if (app.engine.recording || !e.isPrimary) return;
      dragged = false;
      const x0 = e.clientX, y0 = e.clientY;
      const touch = e.pointerType === 'touch';
      trace(`scribble press ${strip.track.name} ${e.pointerType}`);
      const cancel = (why?: Event | string) => {
        if (press !== null) trace(`scribble cancel: ${typeof why === 'string' ? why : why?.type ?? '?'}`);
        if (press !== null) clearTimeout(press);
        press = null;
        window.removeEventListener('pointermove', moved);
        window.removeEventListener('pointerup', cancel);
        window.removeEventListener('pointercancel', pointerCancel);
        window.removeEventListener('touchmove', touchMoved);
        window.removeEventListener('touchend', touchEnd);
        window.removeEventListener('touchcancel', touchEnd);
      };
      const far = (x: number, y: number) => Math.hypot(x - x0, y - y0) > 8;
      const moved = (ev: PointerEvent) => {
        if (ev.pointerId === e.pointerId && far(ev.clientX, ev.clientY)) cancel('moved');
      };
      // Bei Touch zählt der Finger selbst: Android meldet pointercancel teils schon beim Halten.
      // Wischt er weg (Mixer scrollt), ist es kein langes Drücken mehr.
      const pointerCancel = (ev: PointerEvent) => {
        if (ev.pointerId === e.pointerId && !touch) cancel();
      };
      const touchMoved = (ev: TouchEvent) => {
        if (ev.touches.length > 1 || Array.from(ev.touches).every((tc) => far(tc.clientX, tc.clientY))) cancel('touch moved');
      };
      const touchEnd = (ev: TouchEvent) => {
        if (ev.touches.length === 0) cancel(ev);
      };
      press = window.setTimeout(() => {
        trace('scribble long press');
        cancel();
        dragged = true;
        startReorder(e, {
          app,
          trackId: strip.track.id,
          axis: 'x',
          slop: 0,
          scroller: this.stripsEl.parentElement!,
          items: () => this.strips.filter((x) => x.el.isConnected).map((x) => ({ track: x.track, el: x.el })),
        });
      }, LONG_PRESS_MS);
      window.addEventListener('pointermove', moved);
      window.addEventListener('pointerup', cancel);
      window.addEventListener('pointercancel', pointerCancel);
      if (touch) {
        window.addEventListener('touchmove', touchMoved, { passive: true });
        window.addEventListener('touchend', touchEnd);
        window.addEventListener('touchcancel', touchEnd);
      }
    });
    return strip;
  }

  /** Return-Kanal: wie ein Kanalzug, statt EQ/DYN/Pan aber nur das Rack mit Hall bzw. Echo. */
  private buildReturn(index: number): ReturnStrip {
    const app = this.app;
    const ret = () => app.project.returns[index];
    const letter = AUX_LETTERS[index];
    const el = document.createElement('div');
    el.className = 'strip strip-return';
    el.style.setProperty('--c', AUX_COLORS[index]);
    el.innerHTML = `${screw()}${screw()}<div class="strip-color"></div>
      <div class="io-label"><span>IN</span> AUX ${letter}</div>
      <div class="io-label"><span>OUT</span> MAIN</div>`;
    const vu = new VuMeter();
    const module = document.createElement('button');
    module.className = 'ret-module';
    module.setAttribute('aria-label', `Effekte von Return ${letter} öffnen`);
    module.innerHTML = '<i class="led led-amber"></i><span></span>';
    module.onclick = () => this.onFx(auxRackId(index));
    const tag = document.createElement('div');
    tag.className = 'ret-tag';
    tag.innerHTML = `<b>${letter}</b>RETURN`;
    const mute = button('btn-mute', 'MUTE');
    const btns = document.createElement('div');
    btns.className = 'strip-buttons';
    btns.append(mute);
    const fader = new Fader();
    const dbLcd = document.createElement('div');
    dbLcd.className = 'lcd lcd-small';
    const fsec = document.createElement('div');
    fsec.className = 'fader-section';
    fsec.append(fader.el);
    const scribble = document.createElement('div');
    scribble.className = 'scribble';
    const name = document.createElement('button');
    name.className = 'scribble-name';
    name.tabIndex = -1;
    name.setAttribute('aria-label', 'Return umbenennen');
    scribble.append(name);
    const num = document.createElement('div');
    num.className = 'channel-num';
    num.textContent = `AUX ${letter}`;
    el.append(vu.el, module, tag, btns, dbLcd, fsec, scribble, num);
    fader.onChange = (db) => {
      ret().volumeDb = db;
      dbLcd.textContent = formatDb(db);
      app.changed();
    };
    mute.onclick = () => {
      ret().mute = !ret().mute;
      app.changed();
    };
    name.onclick = async () => {
      const v = await renameDialog(`Return ${letter} umbenennen`, ret().name, { maxLength: 12 });
      if (!v || v === DELETE) return;
      ret().name = v;
      app.changed(true);
    };
    return { el, vu, fader, dbLcd, mute, module, name, key: '' };
  }

  private renderReturn(s: ReturnStrip, r: AuxReturn, active: boolean): void {
    s.fader.setDb(r.volumeDb);
    s.dbLcd.textContent = formatDb(r.volumeDb);
    s.mute.classList.toggle('on', r.mute);
    s.name.textContent = this.view.narrow ? abbreviateName(r.name, NARROW_NAME) : r.name;
    s.name.title = r.name;
    s.mute.querySelector('span')!.textContent = this.view.narrow ? 'M' : 'MUTE';
    const key = `${active}|${r.fx.map((u) => `${u.type}${u.on}`).join(',')}`;
    if (key === s.key) return;
    s.key = key;
    // Die Lampe brennt, wenn der Return gerade Signal bekommt und rechnet
    s.module.querySelector('.led')!.classList.toggle('on', active && activeUnits(r.fx) > 0);
    s.module.querySelector('span')!.textContent = r.fx.length ? r.fx.map((u) => fxDef(u.type)?.short ?? u.type).join(' › ') : 'LEER';
    s.module.classList.toggle('ret-out', activeUnits(r.fx) === 0);
  }

  /** Meter animieren (nur wenn das Fenster sichtbar ist). */
  tick(dt: number): void {
    const e = this.app.engine;
    const meters = !this.hides('meter');
    for (const s of this.strips) {
      // Bei vielen Spuren liegen die meisten Kanalzüge außerhalb: deren Meter nicht zeichnen
      if (!this.visible.has(s.el)) continue;
      // Fader, Pan, Sends und Mute folgen der Automation
      if (e.playing && (AUTO_PARAMS.some((param) => autoOn(s.track, param)) || this.app.automationWriting)) this.showLive(s);
      const a = s.track.armed && e.micOpen ? e.inputMeters() : e.metersFor(s.track.id) ?? null;
      if (meters) s.vu.update(a, dt);
      s.dyn.meter(e.gainReduction(s.track.id), dt);
    }
    if (meters) this.returns.forEach((r, i) => r.vu.update(e.returnMeter(i) ?? null, dt));
    this.compPanel.tick(dt);
    // Bank-Leiste gibt es nur hochkant (gleiche Media Query wie in styles.css). Nicht per
    // offsetParent prüfen: das erzwänge jedes Bild ein Layout, nachdem die Meter gezeichnet haben
    if (isPortrait()) this.updateRail();
    this.masterVu[0].update(e.masterMeters[0], dt);
    this.masterVu[1].update(e.masterMeters[1], dt);
    this.peakMeter.update(e.masterMeters, dt);
    this.masterMods.meter(e.bus.compGr, e.bus.limitGr, dt);
  }
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}
