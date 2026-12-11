// FX-Rack in der Oberfläche: kleine FX-Taste im Kanalzug und das breite Rack-Fenster, in dem
// die Effekte als Module nebeneinander in einem Rahmen stecken (Signalfluss von links nach rechts,
// wie in einem Lunchbox-Rack). Die Frontplatten baut das Fenster selbst aus den Parameterlisten
// der Registry, neue Effekte brauchen also keinen eigenen Oberflächen-Code.
import { shownTracks } from '../model';
import type { App } from '../app';
import { AUX_COLORS, AUX_COUNT, AUX_LETTERS } from '../auxsend';
import {
  FX_CATEGORIES,
  MAX_FX,
  activeUnits,
  createPluginUnit,
  createUnit,
  defaultParams,
  formatParam,
  fxByCategory,
  fxDef,
  moveUnit,
  paramFromNorm,
  paramToNorm,
  unitShort,
} from '../fx/registry';
import { type PluginEntry, type PluginScan, native } from '../audio/native/bridge';
import type { NativeEngine } from '../audio/native/engine';
import type { FxDef, FxParamDef, FxUnit } from '../fx/types';
import { decodeTune, noteName } from '../audio/tunedsp';
import { DN_BANDS, profileOf } from '../audio/denoisedsp';
import { finishLearn, startLearn } from '../fx/learn';
import { GrMeter } from './comp';
import { confirmDialog } from './confirm';
import { RotaryKnob } from './controls';
import { GrNeedle } from './master';

/** LEDs der Korrektur-Anzeige im PITCH TUNE (ungerade: die mittlere steht für 0 Cent) */
const TUNE_LEDS = 11;

/** Kennung des Racks auf der Summe (statt einer Spur-ID) */
export const MASTER_RACK = 'master';

/** Kennung des Racks eines AUX-Returns */
const AUX_PREFIX = 'aux:';
export function auxRackId(index: number): string {
  return AUX_PREFIX + index;
}

/** Wem das Rack gehört: einer Spur oder der Master-Sektion */
interface RackHost {
  id: string;
  name: string;
  color: string;
  fx: FxUnit[];
}

function screw(): string {
  return `<span class="screw" style="--r:${Math.floor(Math.random() * 180)}deg"></span>`;
}

// ---------- FX-Taste im Kanalzug ----------

export class FxModule {
  readonly el: HTMLButtonElement;
  private led: HTMLElement;
  private count: HTMLElement;
  private key = '';

  constructor(onOpen: () => void) {
    this.el = document.createElement('button');
    this.el.className = 'fx-module';
    this.el.setAttribute('aria-label', 'FX-Rack öffnen');
    this.el.innerHTML = '<i class="led led-amber"></i><span>FX</span><b></b>';
    this.led = this.el.querySelector('.led')!;
    this.count = this.el.querySelector('b')!;
    this.el.onclick = onOpen;
  }

  update(rack: readonly FxUnit[]): void {
    const on = activeUnits(rack);
    const key = `${rack.length}/${on}`;
    if (key === this.key) return;
    this.key = key;
    this.led.classList.toggle('on', on > 0);
    this.count.textContent = rack.length ? String(rack.length) : '';
    this.el.title = rack.length ? rack.map(unitShort).join(' › ') : 'FX-Rack leer';
  }
}

// ---------- Ein Modul im Rack ----------

interface Control {
  def: FxParamDef;
  knob?: RotaryKnob;
  buttons?: HTMLButtonElement[];
  value: HTMLElement;
}

class UnitView {
  readonly el: HTMLElement;
  private controls: Control[] = [];
  private inBtn: HTMLButtonElement;
  private touched: Control | null = null;
  private reels: HTMLElement | null = null;
  private lfo: HTMLElement | null = null;
  private needle: GrNeedle | null = null;
  private leds: GrMeter | null = null;
  private lamps: HTMLElement[] = [];
  private tune: { lcd: HTMLElement; leds: HTMLElement[]; text: string; lit: number } | null = null;
  private on = true;

  constructor(
    readonly unit: FxUnit,
    readonly def: FxDef,
    actions: {
      edit: (fn: (u: FxUnit) => void, structural?: boolean) => void;
      move: (dir: number) => void;
      remove: () => void;
      reset: () => void;
      /** Nur Plugins: Oberfläche öffnen; undefined = geht hier nicht (Browser) */
      openEditor?: () => void;
      /** Nur Plugins: warum es nicht lädt */
      pluginError?: () => string | undefined;
      /** Nur DENOISER: LEARN gedrückt */
      learn?: () => void;
    },
  ) {
    this.el = document.createElement('div');
    this.el.className = def.wide ? 'fx-unit fx-wide' : 'fx-unit';
    if (def.skin) this.el.classList.add(`fx-skin-${def.skin}`);
    this.el.style.setProperty('--plate', def.plate);
    this.el.style.setProperty('--ink', def.ink);
    this.el.innerHTML = `${screw()}${screw()}
      <div class="fx-unit-name"></div>
      <button class="hw-btn btn-eqin fx-in"><span>IN</span></button>
      <div class="fx-ctrls"></div>
      <div class="fx-unit-foot">
        <button class="fx-foot-btn" data-act="left" aria-label="Nach links">◀</button>
        <button class="fx-foot-btn" data-act="reset" aria-label="Grundstellung">↺</button>
        <button class="fx-foot-btn fx-del" data-act="del" aria-label="Entfernen">✕</button>
        <button class="fx-foot-btn" data-act="right" aria-label="Nach rechts">▶</button>
      </div>${screw()}${screw()}`;
    this.el.querySelector('.fx-unit-name')!.textContent = def.name;
    if (def.type === 'plugin') {
      this.pluginError = actions.pluginError;
      this.buildPlugin(unit, actions.openEditor);
    }
    this.inBtn = this.el.querySelector('.fx-in')!;
    this.inBtn.onclick = () => actions.edit((u) => (u.on = !u.on), true);
    this.el.querySelector('.fx-unit-foot')!.addEventListener('click', (e) => {
      const act = (e.target as HTMLElement).closest('button')?.dataset.act;
      if (act === 'left') actions.move(-1);
      else if (act === 'right') actions.move(1);
      else if (act === 'del') actions.remove();
      else if (act === 'reset') actions.reset();
    });
    const ctrls = this.el.querySelector<HTMLElement>('.fx-ctrls')!;
    const switches = document.createElement('div');
    switches.className = 'fx-switches';
    this.onLearn = actions.learn;
    for (const p of def.params) {
      if (p.hidden) continue;
      const value = document.createElement('div');
      value.className = 'eq-value fx-value';
      const c: Control = { def: p, value };
      if (p.options) {
        // Stufenschalter als Tastenreihe, wie die Geschwindigkeitswahl an einer Bandmaschine
        const wrap = document.createElement('div');
        wrap.className = `fx-switch fx-p-${p.id}`;
        const row = document.createElement('div');
        row.className = 'fx-switch-row';
        c.buttons = p.options.map((label, i) => {
          const b = document.createElement('button');
          b.className = 'hw-btn fx-opt';
          b.innerHTML = `<span>${label}</span>`;
          b.onclick = () => actions.edit((u) => (u.params[p.id] = i));
          row.append(b);
          return b;
        });
        const lab = document.createElement('div');
        lab.className = 'fx-switch-label';
        lab.textContent = p.label;
        wrap.append(row, lab);
        // Eigene Frontplatten ordnen die Schalter per CSS-Raster zwischen die Knöpfe
        (def.skin ? ctrls : switches).append(wrap);
      } else {
        const knob = new RotaryKnob({ label: p.label, color: p.color ?? '#45484d', size: p.big ? 'lg' : 'sm', def: paramToNorm(p, p.def), ends: p.ends });
        const wrap = document.createElement('div');
        wrap.className = `eq-knob fx-knob fx-p-${p.id}${p.big ? ' fx-big' : ''}`;
        wrap.append(knob.el, value);
        ctrls.append(wrap);
        c.knob = knob;
        knob.onChange = (n) => actions.edit((u) => (u.params[p.id] = paramFromNorm(p, n)));
        knob.onTouch = (active) => {
          this.touched = active ? c : null;
        };
      }
      this.controls.push(c);
    }
    if (switches.childElementCount) ctrls.after(switches);
    if (def.meter) ctrls.prepend(this.buildMeter(def.meter));
    if (def.deco === 'lfo') {
      this.lfo = document.createElement('i');
      this.lfo.className = 'led led-red fx-lfo';
      this.el.querySelector('.fx-unit-name')!.append(this.lfo);
    }
    if (def.deco === 'reels') {
      this.reels = document.createElement('div');
      this.reels.className = 'fx-reels';
      this.reels.innerHTML = '<i></i><i></i>';
      this.el.querySelector('.fx-unit-foot')!.before(this.reels);
    }
    this.update(unit, 0, 1);
  }

  private onLearn?: () => void;
  private dn: { svg: SVGSVGElement; curve: SVGPolylineElement; state: HTMLElement; learn: HTMLButtonElement; key: string } | null = null;

  private pluginError?: () => string | undefined;
  private plugNote: HTMLElement | null = null;
  private plugErr: string | undefined = undefined;

  /** Frontplatte eines fremden Plugins: Name, Hersteller, Format und die Taste zum Editor */
  private buildPlugin(u: FxUnit, open?: () => void): void {
    this.el.classList.add('fx-plugin');
    const ref = u.plugin;
    this.el.querySelector('.fx-unit-name')!.textContent = ref?.format === 'clap' ? 'CLAP' : 'VST3';
    const face = document.createElement('div');
    face.className = 'fx-plug';
    face.innerHTML = `<div class="fx-plug-name"></div><div class="fx-plug-vendor"></div>
      <button class="hw-btn fx-plug-open"><span>EDITOR</span></button>
      <div class="fx-plug-note"></div>`;
    face.querySelector('.fx-plug-name')!.textContent = ref?.name ?? 'Plugin';
    face.querySelector('.fx-plug-vendor')!.textContent = ref?.vendor ?? '';
    const btn = face.querySelector<HTMLButtonElement>('.fx-plug-open')!;
    this.plugNote = face.querySelector('.fx-plug-note');
    if (open) btn.onclick = open;
    else {
      // Browser: Plugin bleibt drin (mit Zustand), klingt aber nicht
      btn.disabled = true;
      this.plugNote!.textContent = 'NUR IN DER DESKTOP-APP · ÜBERBRÜCKT';
      this.el.classList.add('fx-plug-off');
    }
    this.el.querySelector('.fx-ctrls')!.append(face);
    this.el.querySelector<HTMLButtonElement>('[data-act="reset"]')!.hidden = true;
  }

  /** Meldung der Engine, wenn das Plugin nicht lädt (kommt nach dem Einsetzen, daher laufend) */
  refreshPlugin(): void {
    if (!this.pluginError) return;
    const err = this.pluginError();
    if (err === this.plugErr) return;
    this.plugErr = err;
    this.plugNote!.textContent = err ? `LÄDT NICHT: ${err}` : '';
    this.plugNote!.title = err ?? '';
    this.el.classList.toggle('fx-plug-off', !!err);
  }

  private buildMeter(kind: 'vu' | 'leds' | 'gate' | 'tune' | 'denoise'): HTMLElement {
    const m = document.createElement('div');
    m.className = `fx-meter fx-meter-${kind}`;
    if (kind === 'denoise') {
      // Kleines Display mit dem gelernten Rauschbild (wird nur bei Änderung neu gezeichnet), LEARN-Taste
      // und LED-Kette der Absenkung
      m.innerHTML = `<div class="fx-dn-lcd"><svg viewBox="0 0 100 40" preserveAspectRatio="none" aria-hidden="true">
          <path class="fx-dn-grid" d="M0 10H100M0 20H100M0 30H100M25 0V40M50 0V40M75 0V40"/>
          <polyline class="fx-dn-curve" points=""/></svg><span class="fx-dn-state"></span></div>
        <div class="fx-dn-row"><button class="hw-btn fx-dn-learn" aria-label="Rauschen lernen"><i class="led led-red"></i><span>LEARN</span></button></div>`;
      this.leds = new GrMeter('fx-gr', true);
      m.querySelector('.fx-dn-row')!.append(this.leds.el);
      const learn = m.querySelector<HTMLButtonElement>('.fx-dn-learn')!;
      learn.onclick = () => this.onLearn?.();
      this.dn = {
        svg: m.querySelector('svg')!,
        curve: m.querySelector('.fx-dn-curve')!,
        state: m.querySelector('.fx-dn-state')!,
        learn,
        key: '',
      };
      return m;
    }
    if (kind === 'tune') {
      // Grüne Notenanzeige wie ein altes LCD, darunter die Korrektur als LED-Kette (♭ links, ♯ rechts)
      const lcd = document.createElement('div');
      lcd.className = 'fx-tune-lcd';
      lcd.textContent = '--';
      const row = document.createElement('div');
      row.className = 'fx-tune-leds';
      const leds: HTMLElement[] = [];
      for (let i = 0; i < TUNE_LEDS; i++) {
        const led = document.createElement('i');
        const off = Math.abs(i - (TUNE_LEDS - 1) / 2);
        led.className = off === 0 ? 'led led-green' : off <= 2 ? 'led led-amber' : 'led led-red';
        leds.push(led);
        row.append(led);
      }
      const lab = document.createElement('div');
      lab.className = 'fx-meter-label fx-tune-scale';
      lab.innerHTML = '<span>−100</span><span>CORRECTION</span><span>+100</span>';
      m.append(lcd, row, lab);
      this.tune = { lcd, leds, text: '--', lit: -1 };
      return m;
    }
    if (kind === 'vu') {
      this.needle = new GrNeedle(true);
      m.append(this.needle.el);
      return m;
    }
    if (kind === 'gate') {
      // Zwei Lampen wie an den alten Gates: grün = offen, rot = zu
      const lamps = document.createElement('div');
      lamps.className = 'fx-gate-lamps';
      lamps.innerHTML = '<span><i class="led led-green"></i>OPEN</span><span><i class="led led-red"></i>SHUT</span>';
      this.lamps = [...lamps.querySelectorAll<HTMLElement>('.led')];
      m.append(lamps);
    }
    this.leds = new GrMeter('fx-gr', true);
    const lab = document.createElement('div');
    lab.className = 'fx-meter-label';
    lab.textContent = 'GAIN REDUCTION';
    m.append(this.leds.el, lab);
    return m;
  }

  /** Pegelreduktion (dB) auf das Meter der Frontplatte; dt in s */
  meter(gr: number, dt: number): void {
    if (this.tune) {
      this.tuneMeter(this.on ? gr : 0);
      return;
    }
    this.needle?.update(gr, dt);
    this.leds?.update(gr, dt);
    if (this.lamps.length) {
      const open = gr < 1 && this.on;
      this.lamps[0].classList.toggle('on', open);
      this.lamps[1].classList.toggle('on', !open && this.on);
    }
  }

  /** Display des DENOISER: Rauschbild als Kurve, Zustand als Schrift, LEARN-Lampe */
  private updateDenoise(u: FxUnit): void {
    const d = this.dn!;
    const prof = profileOf(u.params);
    const learning = u.params.learn >= 0.5;
    const auto = !(u.params.mode >= 0.5);
    const state = learning ? 'LEARNING …' : auto ? 'AUTO' : prof ? 'PROFIL' : 'KEIN PROFIL · LEARN';
    const key = `${state}|${prof?.join(',') ?? ''}`;
    if (key === d.key) return;
    d.key = key;
    d.state.textContent = state;
    d.learn.classList.toggle('on', learning);
    d.learn.querySelector('.led')!.classList.toggle('on', learning);
    d.svg.parentElement!.classList.toggle('learning', learning);
    d.svg.parentElement!.classList.toggle('dim', auto || !prof);
    if (!prof) {
      d.curve.setAttribute('points', '');
      return;
    }
    // Pegel relativ zum lautesten Band: 60 dB Fensterhöhe
    const top = Math.max(...prof) + 10;
    const pts = prof.map((v, k) => `${((k / (DN_BANDS - 1)) * 100).toFixed(1)},${Math.min(40, Math.max(0, ((top - v) / 60) * 40)).toFixed(1)}`);
    d.curve.setAttribute('points', pts.join(' '));
  }

  /** Notenanzeige und Cent-LED des PITCH TUNE (Wert aus encodeTune) */
  private tuneMeter(v: number): void {
    const t = this.tune!;
    const r = decodeTune(v);
    const text = r ? noteName(r.note) : '--';
    // Korrektur -100…+100 Cent auf die LED-Kette, die mittlere LED = keine Korrektur
    const half = (TUNE_LEDS - 1) / 2;
    const lit = r ? half + Math.max(-half, Math.min(half, Math.round((r.cents / 100) * half))) : -1;
    if (text !== t.text) {
      t.text = text;
      t.lcd.textContent = text;
      t.lcd.classList.toggle('on', !!r);
    }
    if (lit !== t.lit) {
      if (t.lit >= 0) t.leds[t.lit].classList.remove('on');
      if (lit >= 0) t.leds[lit].classList.add('on');
      t.lit = lit;
    }
  }

  get hasMeter(): boolean {
    return !!(this.needle || this.leds || this.tune);
  }

  update(u: FxUnit, index: number, count: number): void {
    for (const c of this.controls) {
      const v = u.params[c.def.id];
      if (c.knob && c !== this.touched) c.knob.set(paramToNorm(c.def, v));
      c.buttons?.forEach((b, i) => b.classList.toggle('on', i === Math.round(v)));
      c.value.textContent = formatParam(c.def, v);
    }
    this.on = u.on;
    this.inBtn.classList.toggle('on', u.on);
    this.el.classList.toggle('fx-out', !u.on);
    // Spulen drehen schneller, je höher die Bandgeschwindigkeit
    this.reels?.style.setProperty('--spin', `${2.4 / Math.pow(2, Math.round(u.params.speed ?? 1))}s`);
    // Modulations-Lampe pulsiert im Takt von RATE
    this.lfo?.style.setProperty('--lfo', `${1 / Math.max(0.05, u.params.rate ?? 1)}s`);
    this.refreshPlugin();
    if (this.dn) this.updateDenoise(u);
    this.el.querySelector<HTMLButtonElement>('[data-act="left"]')!.disabled = index === 0;
    this.el.querySelector<HTMLButtonElement>('[data-act="right"]')!.disabled = index === count - 1;
  }
}

// ---------- Rack-Fenster ----------

export class FxPanel {
  readonly el: HTMLElement;
  private trackId: string | null = null;
  private slotsEl: HTMLElement;
  private picker: HTMLElement;
  private nameEl: HTMLElement;
  private colorEl: HTMLElement;
  private readout: HTMLElement;
  private views = new Map<string, UnitView>();
  private key = '';

  constructor(private app: App) {
    this.el = document.createElement('div');
    this.el.className = 'eq-backdrop fx-backdrop hidden';
    this.el.innerHTML = `
      <div class="eq-panel fx-panel" role="dialog" aria-label="FX-Rack">
        <div class="eq-head">
          <button class="eq-nav" data-dir="-1" aria-label="Vorheriger Kanal">◀</button>
          <div class="eq-name"><span class="eq-color"></span><b></b></div>
          <button class="eq-nav" data-dir="1" aria-label="Nächster Kanal">▶</button>
          <div class="eq-model">FX RACK</div>
          <div class="fx-readout"></div>
          <button class="eq-close" aria-label="Schließen">✕</button>
        </div>
        <div class="fx-rack">
          <div class="fx-rail"></div>
          <div class="fx-slots"></div>
          <div class="fx-rail"></div>
        </div>
        <div class="fx-picker hidden">
          <div class="fx-picker-box" role="dialog" aria-label="Effekt einsetzen">
            <div class="fx-picker-head">
              <div class="fx-picker-title">EFFEKT EINSETZEN</div>
              <div class="fx-picker-where"></div>
              <button class="eq-close fx-picker-cancel" aria-label="Abbrechen">✕</button>
            </div>
            <div class="fx-picker-list"></div>
          </div>
        </div>
      </div>`;
    this.slotsEl = this.el.querySelector('.fx-slots')!;
    this.picker = this.el.querySelector('.fx-picker')!;
    this.nameEl = this.el.querySelector('.eq-name b')!;
    this.colorEl = this.el.querySelector('.eq-color')!;
    this.readout = this.el.querySelector('.fx-readout')!;
    this.el.addEventListener('pointerdown', (e) => {
      if (e.target === this.el) this.close();
    });
    this.el.querySelector<HTMLButtonElement>('.eq-close')!.onclick = () => this.close();
    for (const b of this.el.querySelectorAll<HTMLButtonElement>('.eq-nav')) {
      b.onclick = () => this.step(Number(b.dataset.dir));
    }
    // Auswahl als Raster: eine Spalte je Kategorie, die Kacheln füllen die Höhe (große Tippflächen)
    const list = this.el.querySelector<HTMLElement>('.fx-picker-list')!;
    for (const cat of FX_CATEGORIES) {
      const col = document.createElement('div');
      col.className = 'fx-picker-col';
      const head = document.createElement('div');
      head.className = 'fx-picker-cat';
      head.textContent = cat.label;
      col.append(head);
      for (const def of fxByCategory(cat.id)) {
        const b = document.createElement('button');
        b.className = 'fx-pick';
        if (def.skin) b.classList.add(`fx-skin-${def.skin}`);
        b.style.setProperty('--plate', def.plate);
        b.style.setProperty('--ink', def.ink);
        b.innerHTML = `${screw()}${screw()}<b class="fx-pick-name"></b><small class="fx-pick-desc"></small>`;
        b.querySelector('.fx-pick-name')!.textContent = def.name;
        b.querySelector('.fx-pick-desc')!.textContent = def.description;
        b.onclick = () => this.insert(def.type);
        col.append(b);
      }
      list.append(col);
    }
    if (this.app.engine.hostsPlugins) list.append(this.buildPluginColumn());
    this.el.querySelector<HTMLButtonElement>('.fx-picker-cancel')!.onclick = () => this.showPicker(false);
    this.picker.addEventListener('pointerdown', (e) => {
      if (e.target === this.picker) this.showPicker(false);
    });
  }

  get isOpen(): boolean {
    return this.trackId !== null;
  }

  // ---------- Fremde Plugins (Desktop-App) ----------

  private plugList: HTMLElement | null = null;
  private plugStatus: HTMLElement | null = null;
  private plugSearch: HTMLInputElement | null = null;
  private plugScan: PluginScan | null = null;
  private plugBusy = false;

  /** Spalte mit den gefundenen VST3/CLAP-Plugins: Suchfeld, Liste nach Hersteller, NEU SUCHEN */
  private buildPluginColumn(): HTMLElement {
    const col = document.createElement('div');
    col.className = 'fx-picker-col fx-picker-plugins';
    col.innerHTML = `<div class="fx-picker-cat">PLUGINS · VST3 & CLAP</div>
      <input class="fx-plug-search" type="search" placeholder="Suchen …" aria-label="Plugins durchsuchen">
      <div class="fx-plug-list"></div>
      <div class="fx-plug-foot"><span class="fx-plug-status"></span><button class="hw-btn fx-plug-rescan"><span>NEU SUCHEN</span></button></div>`;
    this.plugList = col.querySelector('.fx-plug-list');
    this.plugStatus = col.querySelector('.fx-plug-status');
    this.plugSearch = col.querySelector('.fx-plug-search');
    this.plugSearch!.oninput = () => this.renderPlugins();
    col.querySelector<HTMLButtonElement>('.fx-plug-rescan')!.onclick = () => void this.loadPlugins(true);
    return col;
  }

  private async loadPlugins(rescan: boolean): Promise<void> {
    if (this.plugBusy) return;
    this.plugBusy = true;
    this.plugStatus!.textContent = rescan || !this.plugScan ? 'Suche Plugins …' : '';
    try {
      this.plugScan = await native.plugins(rescan);
      const n = this.plugScan.plugins.length;
      const bad = this.plugScan.failed.length;
      this.plugStatus!.textContent = `${n} Plugin${n === 1 ? '' : 's'}${bad ? ` · ${bad} ließen sich nicht öffnen` : ''}`;
      this.plugStatus!.title = this.plugScan.failed.map((f) => `${f.path}: ${f.error}`).join('\n') || this.plugScan.dirs.join('\n');
    } catch (e) {
      this.plugStatus!.textContent = `Suche fehlgeschlagen: ${e}`;
    }
    this.plugBusy = false;
    this.renderPlugins();
  }

  private renderPlugins(): void {
    const list = this.plugList;
    if (!list) return;
    list.innerHTML = '';
    // Instrumente gehören auf Instrument-Spuren (Instrument-Fenster), nicht ins FX-Rack
    const all = (this.plugScan?.plugins ?? []).filter((p) => !p.instrument);
    const q = (this.plugSearch?.value ?? '').trim().toLowerCase();
    const shown = all.filter((p) => !q || `${p.name} ${p.vendor} ${p.category}`.toLowerCase().includes(q));
    if (!shown.length) {
      const empty = document.createElement('div');
      empty.className = 'fx-plug-empty';
      empty.textContent = this.plugBusy ? '' : all.length ? 'Nichts gefunden.' : 'Keine Plugins gefunden. VST3 gehört nach „Common Files\\VST3“, CLAP nach „Common Files\\CLAP“.';
      list.append(empty);
      return;
    }
    let vendor = '';
    for (const p of shown) {
      if (p.vendor !== vendor) {
        vendor = p.vendor;
        const h = document.createElement('div');
        h.className = 'fx-plug-vhead';
        h.textContent = vendor || 'Unbekannt';
        list.append(h);
      }
      const b = document.createElement('button');
      b.className = 'fx-plug-item';
      b.innerHTML = '<b></b><small></small>';
      b.querySelector('b')!.textContent = p.name;
      b.querySelector('small')!.textContent = [p.format.toUpperCase(), p.category].filter(Boolean).join(' · ');
      b.onclick = () => this.insertPlugin(p);
      list.append(b);
    }
  }

  private insertPlugin(p: PluginEntry): void {
    const t = this.track();
    this.showPicker(false);
    if (!t || t.fx.length >= MAX_FX) return;
    const u = createPluginUnit(p);
    t.fx.push(u);
    this.app.changed(true);
    // Gleich die Oberfläche zeigen, wie man es von anderen DAWs kennt
    setTimeout(() => this.openEditor(t.id, u.id), 300);
  }

  private openEditor(host: string, unitId: string): void {
    const t = this.track();
    const u = t?.fx.find((x) => x.id === unitId);
    if (!t || !u?.plugin) return;
    const engine = this.app.engine as NativeEngine;
    engine.openPluginEditor(host, unitId, `${u.plugin.name} · ${t.name}`).catch((e) => this.app.setStatus(`${u.plugin!.name}: ${e}`));
  }

  open(trackId: string): void {
    this.trackId = trackId;
    this.el.classList.remove('hidden');
    this.showPicker(false);
    this.key = '';
    this.render();
  }

  close(): void {
    this.trackId = null;
    this.el.classList.add('hidden');
  }

  private track(): RackHost | undefined {
    if (this.trackId === MASTER_RACK) return { id: MASTER_RACK, name: 'MASTER', color: '#ddd', fx: this.app.project.master.fx };
    const aux = this.auxIndex();
    if (aux !== null) {
      const r = this.app.project.returns[aux];
      return r && { id: this.trackId!, name: `${AUX_LETTERS[aux]} · ${r.name}`, color: AUX_COLORS[aux], fx: r.fx };
    }
    return this.app.track(this.trackId);
  }

  /** Index des Returns, wenn gerade ein Return-Rack offen ist */
  private auxIndex(): number | null {
    if (!this.trackId?.startsWith(AUX_PREFIX)) return null;
    return Number(this.trackId.slice(AUX_PREFIX.length));
  }

  private step(dir: number): void {
    if (this.trackId === MASTER_RACK) return;
    const aux = this.auxIndex();
    if (aux !== null) {
      // Zwischen den beiden Returns blättern
        this.trackId = auxRackId((aux + dir + AUX_COUNT) % AUX_COUNT);
      this.showPicker(false);
      this.render();
      return;
    }
    const tracks = shownTracks(this.app.project).filter((t) => t.kind !== 'folder' || t.bus);
    const i = tracks.findIndex((t) => t.id === this.trackId);
    if (i < 0 || !tracks.length) return;
    this.trackId = tracks[(i + dir + tracks.length) % tracks.length].id;
    this.showPicker(false);
    this.render();
  }

  private showPicker(on: boolean): void {
    this.picker.classList.toggle('hidden', !on);
    if (on && this.plugList && !this.plugScan) void this.loadPlugins(false);
    const t = on ? this.track() : undefined;
    if (t) this.picker.querySelector('.fx-picker-where')!.textContent = `${t.name} · PLATZ ${t.fx.length + 1} VON ${MAX_FX}`;
  }

  private insert(type: string): void {
    const t = this.track();
    this.showPicker(false);
    if (!t || t.fx.length >= MAX_FX) return;
    t.fx.push(createUnit(type));
    this.app.changed(true);
    // Neues Modul sichtbar machen
    requestAnimationFrame(() => this.slotsEl.querySelector('.fx-unit:last-of-type')?.scrollIntoView({ inline: 'nearest', block: 'nearest' }));
  }

  private unitActions(id: string) {
    const find = () => this.track()?.fx.find((u) => u.id === id);
    return {
      edit: (fn: (u: FxUnit) => void, structural = false) => {
        const u = find();
        if (!u) return;
        fn(u);
        this.app.changed(structural);
      },
      move: (dir: number) => {
        const t = this.track();
        if (t && moveUnit(t.fx, id, dir)) this.app.changed(true);
      },
      openEditor: this.app.engine.hostsPlugins ? () => this.trackId && this.openEditor(this.trackId, id) : undefined,
      pluginError: () => (this.trackId ? this.app.engine.pluginError(this.trackId, id) : undefined),
      reset: () => {
        const u = find();
        const def = u && fxDef(u.type);
        if (!u || !def || u.plugin) return;
        // Versteckte Werte (gelerntes Rauschbild) bleiben, nur die Regler gehen in Grundstellung
        const keep = Object.fromEntries(def.params.filter((p) => p.hidden && !p.transient).map((p) => [p.id, u.params[p.id]]));
        u.params = { ...defaultParams(def), ...keep };
        this.app.changed();
      },
      learn: () => {
        const u = find();
        if (!u || !this.trackId) return;
        if (u.params.learn >= 0.5) finishLearn(this.app, this.trackId, id);
        else startLearn(this.app, u);
      },
      remove: async () => {
        const t = this.track();
        const u = find();
        if (!t || !u) return;
        const name = u.plugin ? u.plugin.name : (fxDef(u.type)?.name ?? u.type);
        if (!(await confirmDialog(`${name} entfernen?`, 'Das Modul und seine Einstellungen werden aus dem Rack genommen.', { ok: 'Entfernen', danger: true }))) return;
        const i = t.fx.findIndex((x) => x.id === id);
        if (i < 0) return;
        t.fx.splice(i, 1);
        this.app.changed(true);
      },
    };
  }

  render(): void {
    if (!this.isOpen) return;
    const t = this.track();
    if (!t) {
      this.close();
      return;
    }
    this.nameEl.textContent = t.name;
    this.colorEl.style.background = t.color;
    this.el.style.setProperty('--c', t.color);
    this.el.classList.toggle('rolling', this.app.engine.playing);
    const master = t.id === MASTER_RACK;
    this.el.classList.toggle('fx-master', master);
    const key = t.id + ':' + t.fx.map((u) => u.id).join(',');
    if (key !== this.key) {
      this.key = key;
      this.build(t);
    }
    t.fx.forEach((u, i) => this.views.get(u.id)?.update(u, i, t.fx.length));
    const on = activeUnits(t.fx);
    const where = master ? 'POST BUS COMP · PRE WIDTH' : this.auxIndex() !== null ? 'AUX RETURN · PRE FADER' : 'POST EQ/DYN · PRE FADER';
    this.readout.textContent = t.fx.length ? `${on}/${t.fx.length} IN · ${where}` : `INSERT · ${where}`;
  }

  /** Meter der Dynamik-Module bewegen (aus der Animationsschleife, nur wenn das Fenster offen ist). */
  tick(dt: number): void {
    if (!this.trackId) return;
    for (const v of this.views.values()) {
      if (v.hasMeter) v.meter(this.app.engine.fxReduction(this.trackId, v.unit.id), dt);
      v.refreshPlugin();
    }
  }

  /** Module und leere Plätze neu stecken (nur wenn sich Bestückung oder Reihenfolge ändern). */
  private build(t: RackHost): void {
    const old = this.views;
    this.views = new Map();
    this.slotsEl.innerHTML = '';
    t.fx.forEach((u) => {
      const def = fxDef(u.type);
      if (!def) return;
      // Bestehende Module wiederverwenden, damit ein gerade gedrehter Knopf nicht verschwindet
      const view = old.get(u.id) ?? new UnitView(u, def, this.unitActions(u.id));
      this.views.set(u.id, view);
      this.slotsEl.append(view.el);
    });
    // Leere Plätze mit Blindplatte; der erste davon setzt ein neues Modul ein
    for (let i = t.fx.length; i < MAX_FX; i++) {
      const blank = document.createElement('button');
      blank.className = 'fx-blank';
      if (i === t.fx.length) {
        blank.classList.add('fx-add');
        blank.innerHTML = '<b>+</b><span>EFFEKT</span>';
        blank.setAttribute('aria-label', 'Effekt einsetzen');
        blank.onclick = () => this.showPicker(true);
      } else {
        blank.disabled = true;
        blank.innerHTML = screw() + screw();
      }
      this.slotsEl.append(blank);
    }
  }
}
