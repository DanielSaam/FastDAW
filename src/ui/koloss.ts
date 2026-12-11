// Frontplatte des großen Synths KOLOSS im Instrument-Fenster: links (Hochformat: oben) die vier
// Makro-Regler, daneben Seitentasten wie an einem Hardware-Synth (OSZ, FILTER, HÜLLK., LFO,
// MATRIX, STIMME, ARP, FX) und die Regler der gewählten Seite. Der Preset-Browser ersetzt die
// Seite, bis ein Klang gewählt ist.

import type { App } from '../app';
import { RotaryKnob } from './controls';
import { popupMenu } from './menu';
import { renameDialog } from './rename';
import {
  ARP_LABEL,
  ARP_MODES,
  DEST_LABEL,
  FILTER_LABEL,
  FILTER_TYPES,
  type KolossParams,
  LFO_LABEL,
  LFO_SHAPES,
  MOD_DESTS,
  MOD_SOURCES,
  POLY_MAX,
  SRC_LABEL,
  SUB_SHAPES,
  SYNC,
  UNI_MAX,
} from '../midi/koloss/params';
import { KOLOSS_CATEGORIES, KOLOSS_PRESETS, type KolossPreset, deleteUserPreset, kolossPreset, saveUserPreset, userPresets } from '../midi/koloss/presets';
import { TABLES, previewCycle } from '../midi/koloss/tables';

export const KOLOSS_PAGES = ['OSZ', 'FILTER', 'HÜLLK.', 'LFO', 'MATRIX', 'STIMME', 'ARP', 'FX'] as const;
type Page = (typeof KOLOSS_PAGES)[number] | 'PRESETS';
const PAGE_KEY = 'fastdaw.kolossPage';

interface Scale {
  lo: number;
  hi: number;
  log?: boolean;
  int?: boolean;
  fmt: (v: number) => string;
}

const ms = (v: number) => (v < 1 ? `${Math.round(v * 1000)} ms` : `${v.toFixed(2)} s`);
const pct = (v: number) => `${Math.round(v * 100)} %`;
const hz = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(1)} kHz` : `${v < 10 ? v.toFixed(2) : Math.round(v)} Hz`);
const signed = (v: number, unit = '') => `${v > 0 ? '+' : ''}${Number.isInteger(v) ? v : v.toFixed(1)}${unit}`;

const S = {
  pct: { lo: 0, hi: 1, fmt: pct },
  bip: { lo: -1, hi: 1, fmt: (v: number) => signed(Math.round(v * 100), ' %') },
  pan: { lo: -1, hi: 1, fmt: (v: number) => (Math.abs(v) < 0.01 ? 'MITTE' : v < 0 ? `L ${Math.round(-v * 100)}` : `R ${Math.round(v * 100)}`) },
  oct: { lo: -3, hi: 3, int: true, fmt: (v: number) => signed(v, ' Okt') },
  semi: { lo: -12, hi: 12, int: true, fmt: (v: number) => signed(v, ' HT') },
  fine: { lo: -100, hi: 100, fmt: (v: number) => signed(Math.round(v), ' ct') },
  uni: { lo: 1, hi: UNI_MAX, int: true, fmt: (v: number) => (v === 1 ? 'AUS' : `${v} Stimmen`) },
  cutoff: { lo: 20, hi: 20000, log: true, fmt: hz },
  envOct: { lo: -8, hi: 8, fmt: (v: number) => signed(Math.round(v * 10) / 10, ' Okt') },
  atk: { lo: 0.001, hi: 10, log: true, fmt: ms },
  dec: { lo: 0.005, hi: 10, log: true, fmt: ms },
  rel: { lo: 0.005, hi: 12, log: true, fmt: ms },
  lfoHz: { lo: 0.02, hi: 30, log: true, fmt: hz },
  fade: { lo: 0, hi: 8, fmt: (v: number) => (v < 0.01 ? 'AUS' : ms(v)) },
  glide: { lo: 0, hi: 2, fmt: (v: number) => (v < 0.001 ? 'AUS' : ms(v)) },
  poly: { lo: 1, hi: POLY_MAX, int: true, fmt: (v: number) => `${v} Stimmen` },
  level: { lo: -24, hi: 12, fmt: (v: number) => `${signed(Math.round(v * 10) / 10)} dB` },
  gate: { lo: 0.05, hi: 1, fmt: pct },
  swing: { lo: 0, hi: 0.5, fmt: pct },
  arpOct: { lo: 1, hi: 4, int: true, fmt: (v: number) => `${v} Okt` },
  fb: { lo: 0, hi: 0.95, fmt: pct },
} satisfies Record<string, Scale>;

const C = { osc: '#e8a33d', oscB: '#d8cf3a', filter: '#4a7fd6', filter2: '#3fb6c7', env: '#5cb85c', lfo: '#9b6bd1', mod: '#d965a8', voice: '#bfc3ca', fx: '#d9534f', macro: '#f0e6c8' };

function getPath(o: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((x, k) => (x as Record<string, unknown>)?.[k], o);
}

function setPath(o: unknown, path: string, v: unknown): void {
  const keys = path.split('.');
  const last = keys.pop()!;
  const target = keys.reduce<unknown>((x, k) => (x as Record<string, unknown>)[k], o) as Record<string, unknown>;
  target[last] = v;
}

const toNorm = (s: Scale, v: number) => (s.log ? Math.log(v / s.lo) / Math.log(s.hi / s.lo) : (v - s.lo) / (s.hi - s.lo));
const fromNorm = (s: Scale, n: number) => {
  const v = s.log ? s.lo * Math.pow(s.hi / s.lo, n) : s.lo + (s.hi - s.lo) * n;
  return s.int ? Math.round(v) : v;
};

export interface KolossHost {
  app: App;
  trackId: string;
  body: HTMLElement;
  say: (msg: string) => void;
  /** Nach jeder Änderung (rechnet Clips neu, Live-Töne übernehmen) */
  changed: () => void;
  /** Preset geladen: Kopfzeile neu zeichnen */
  rebuild: () => void;
}

export function buildKoloss(h: KolossHost): void {
  const { app, trackId, body, say, changed } = h;
  const inst = () => app.track(trackId)?.instrument;
  const k = (): KolossParams | undefined => inst()?.koloss;
  const p0 = k();
  if (!p0) return;
  const def = kolossPreset(inst()!.preset);
  let page: Page = (localStorage.getItem(PAGE_KEY) as Page) || 'OSZ';
  if (!KOLOSS_PAGES.includes(page as (typeof KOLOSS_PAGES)[number])) page = 'OSZ';

  body.classList.add('kl-body');
  body.innerHTML = `
    <div class="kl-macros"></div>
    <div class="kl-main">
      <div class="kl-tabs"></div>
      <div class="kl-page"></div>
    </div>`;
  const macrosEl = body.querySelector<HTMLElement>('.kl-macros')!;
  const tabs = body.querySelector<HTMLElement>('.kl-tabs')!;
  const pageEl = body.querySelector<HTMLElement>('.kl-page')!;

  // ---------- Bausteine ----------

  const knob = (label: string, color: string, path: string, s: Scale, after?: (v: number) => void): HTMLElement => {
    const p = k()!;
    const kn = new RotaryKnob({ label, color, size: 'sm', def: toNorm(s, (getPath(def, path) as number) ?? s.lo), detent: s.lo < 0 && s.hi > 0 && !s.log });
    kn.set(toNorm(s, getPath(p, path) as number));
    kn.onChange = (n) => {
      const v = fromNorm(s, n);
      setPath(k(), path, v);
      say(`${label}  ${s.fmt(v)}`);
      after?.(v);
      changed();
    };
    kn.onTouch = (on) => {
      if (on) say(`${label}  ${s.fmt(getPath(k(), path) as number)}`);
    };
    kn.el.dataset.path = path;
    return kn.el;
  };

  /** Taste mit kleiner Beschriftung und Wert; antippen schaltet weiter bzw. öffnet eine Liste */
  const pick = <T extends string | number | boolean>(small: string, path: string, options: { value: T; label: string }[], opts: { cycle?: boolean; title?: string; after?: () => void } = {}): HTMLElement => {
    const b = document.createElement('button');
    b.className = 'pr-btn kl-pick';
    b.innerHTML = `<small></small><b></b>`;
    b.querySelector('small')!.textContent = small;
    if (opts.title) b.title = opts.title;
    const show = () => {
      const v = getPath(k(), path) as T;
      b.querySelector('b')!.textContent = options.find((o) => o.value === v)?.label ?? String(v);
      b.classList.toggle('on', v === true);
    };
    show();
    b.onclick = async () => {
      const cur = getPath(k(), path) as T;
      let v: T | null;
      if (opts.cycle) v = options[(options.findIndex((o) => o.value === cur) + 1) % options.length].value;
      else v = await popupMenu(b, options.map((o) => ({ label: o.label, value: o.value, checked: o.value === cur })), small);
      if (v === null || !k()) return;
      setPath(k(), path, v);
      show();
      say(`${small}  ${options.find((o) => o.value === v)?.label ?? v}`);
      opts.after?.();
      changed();
    };
    return b;
  };

  const onOff = (path: string): { value: boolean; label: string }[] => {
    void path;
    return [
      { value: false, label: 'AUS' },
      { value: true, label: 'EIN' },
    ];
  };

  /** Sektion mit Überschrift; led: Pfad eines An/Aus-Schalters (Lämpchen in der Überschrift) */
  const section = (parent: HTMLElement, title: string, color: string, led?: string): HTMLElement => {
    const box = document.createElement('section');
    box.className = 'inst-sec kl-sec';
    box.style.setProperty('--kc', color);
    box.innerHTML = `<h4></h4><div class="inst-row"></div>`;
    const h4 = box.querySelector('h4')!;
    if (led) {
      const b = document.createElement('button');
      b.className = 'kl-led';
      b.title = `${title} ein/aus`;
      const show = () => {
        const on = !!getPath(k(), led);
        b.classList.toggle('on', on);
        box.classList.toggle('kl-off', !on);
      };
      b.onclick = () => {
        setPath(k(), led, !getPath(k(), led));
        show();
        say(`${title}  ${getPath(k(), led) ? 'EIN' : 'AUS'}`);
        changed();
      };
      show();
      h4.append(b);
    }
    h4.append(title);
    parent.append(box);
    return box.querySelector<HTMLElement>('.inst-row')!;
  };

  // ---------- Makros ----------

  const buildMacros = () => {
    macrosEl.innerHTML = '<h4>MAKROS</h4><div class="kl-macro-grid"></div>';
    const grid = macrosEl.querySelector<HTMLElement>('.kl-macro-grid')!;
    const p = k()!;
    p.macros.forEach((_, i) => {
      const kn = new RotaryKnob({ label: p.macroNames[i], color: C.macro, size: 'sm', def: def.macros[i] ?? 0 });
      kn.set(p.macros[i]);
      kn.el.classList.add('kl-macro');
      kn.onChange = (n) => {
        k()!.macros[i] = n;
        say(`${k()!.macroNames[i]}  ${pct(n)}`);
        changed();
      };
      kn.onTouch = (on) => {
        if (on) say(`${k()!.macroNames[i]}  ${pct(k()!.macros[i])}  · MAKRO ${i + 1} in der MATRIX`);
      };
      grid.append(kn.el);
    });
  };

  // ---------- Seiten ----------

  const scope = (osc: 'a' | 'b'): HTMLElement => {
    const el = document.createElement('div');
    el.className = 'kl-scope';
    const draw = () => {
      const o = k()![osc];
      const pts = previewCycle(o.table, o.pos, 64);
      const d = pts.map((v, i) => `${((i / 63) * 100).toFixed(1)},${(20 - v * 16).toFixed(1)}`).join(' ');
      el.innerHTML = `<svg viewBox="0 0 100 40" preserveAspectRatio="none"><line x1="0" y1="20" x2="100" y2="20"/><polyline points="${d}"/></svg><span>${TABLES[o.table].name}</span>`;
    };
    draw();
    (el as HTMLElement & { redraw?: () => void }).redraw = draw;
    return el;
  };

  const oscRow = (osc: 'a' | 'b', title: string, color: string) => {
    const row = section(pageEl, title, color, `${osc}.on`);
    const sc = scope(osc);
    const redraw = () => (sc as HTMLElement & { redraw: () => void }).redraw();
    row.append(
      sc,
      pick(
        'WAVETABLE',
        `${osc}.table`,
        TABLES.map((t, i) => ({ value: i, label: t.name })),
        { after: redraw },
      ),
      knob('POSITION', color, `${osc}.pos`, S.pct, redraw),
      knob('OKTAVE', color, `${osc}.oct`, S.oct),
      knob('HALBTON', color, `${osc}.semi`, S.semi),
      knob('FEIN', color, `${osc}.fine`, S.fine),
      knob('UNISONO', C.voice, `${osc}.uni`, S.uni),
      knob('DETUNE', C.voice, `${osc}.detune`, S.pct),
      knob('BREITE', C.voice, `${osc}.spread`, S.pct),
      knob('PAN', C.voice, `${osc}.pan`, S.pan),
      knob('PEGEL', '#d9534f', `${osc}.level`, S.pct),
    );
  };

  const filterRow = (f: 'f1' | 'f2', title: string, color: string) => {
    const row = section(pageEl, title, color, `${f}.on`);
    row.append(
      pick(
        'TYP',
        `${f}.type`,
        FILTER_TYPES.map((t) => ({ value: t, label: FILTER_LABEL[t] })),
      ),
      knob('CUTOFF', color, `${f}.cutoff`, S.cutoff),
      knob('RESO', color, `${f}.reso`, S.pct),
      knob('DRIVE', '#d9534f', `${f}.drive`, S.pct),
      knob('HÜLLK. 2', C.env, `${f}.env`, S.envOct),
      knob('TASTE', C.voice, `${f}.key`, S.pct),
    );
    return row;
  };

  const envSec = (e: 'env1' | 'env2' | 'env3', title: string) => {
    const row = section(pageEl, title, C.env);
    row.append(knob('ATTACK', C.env, `${e}.a`, S.atk), knob('DECAY', C.env, `${e}.d`, S.dec), knob('SUSTAIN', C.env, `${e}.s`, S.pct), knob('RELEASE', C.env, `${e}.r`, S.rel));
  };

  const lfoSec = (l: 'lfo1' | 'lfo2' | 'lfo3', title: string) => {
    const row = section(pageEl, title, C.lfo);
    const rate = knob('TEMPO', C.lfo, `${l}.rate`, S.lfoHz);
    const showRate = () => rate.classList.toggle('kl-dim', (k()![l].sync ?? 0) > 0);
    showRate();
    row.append(
      pick(
        'FORM',
        `${l}.shape`,
        LFO_SHAPES.map((s) => ({ value: s, label: LFO_LABEL[s] })),
      ),
      pick(
        'SYNC',
        `${l}.sync`,
        SYNC.map((s, i) => ({ value: i, label: s.label })),
        { after: showRate },
      ),
      rate,
      knob('EINBLEND.', C.lfo, `${l}.fade`, S.fade),
      pick(
        'START',
        `${l}.retrig`,
        [
          { value: true, label: 'NOTE' },
          { value: false, label: 'FREI' },
        ],
        { cycle: true, title: 'NOTE: startet mit jedem Anschlag neu; FREI: läuft für alle Stimmen gemeinsam durch' },
      ),
    );
  };

  const fxCat = (title: string, led: string) => section(pageEl, title, C.fx, led);

  const pages: Record<(typeof KOLOSS_PAGES)[number], () => void> = {
    OSZ: () => {
      oscRow('a', 'OSZILLATOR A', C.osc);
      oscRow('b', 'OSZILLATOR B', C.oscB);
    },
    FILTER: () => {
      filterRow('f1', 'FILTER 1', C.filter);
      const r2 = filterRow('f2', 'FILTER 2', C.filter2);
      r2.append(
        pick(
          'WEG',
          'serial',
          [
            { value: true, label: 'SERIELL' },
            { value: false, label: 'PARALLEL' },
          ],
          { cycle: true, title: 'Seriell: F1 → F2; parallel: beide aus den Oszillatoren, gemischt mit BALANCE' },
        ),
        knob('BALANCE', C.filter2, 'balance', S.pct),
      );
    },
    'HÜLLK.': () => {
      envSec('env1', 'HÜLLK. 1 · LAUTSTÄRKE');
      envSec('env2', 'HÜLLK. 2 · FILTER');
      envSec('env3', 'HÜLLK. 3 · MOD');
    },
    LFO: () => {
      lfoSec('lfo1', 'LFO 1');
      lfoSec('lfo2', 'LFO 2');
      lfoSec('lfo3', 'LFO 3');
    },
    MATRIX: () => {
      const grid = document.createElement('div');
      grid.className = 'kl-matrix';
      pageEl.append(grid);
      k()!.mods.forEach((_, i) => {
        const slot = document.createElement('div');
        slot.className = 'kl-slot';
        slot.innerHTML = `<i>${i + 1}</i>`;
        slot.append(
          pick(
            'QUELLE',
            `mods.${i}.src`,
            MOD_SOURCES.map((s) => ({ value: s, label: SRC_LABEL[s] })),
          ),
          pick(
            'ZIEL',
            `mods.${i}.dst`,
            MOD_DESTS.map((d) => ({ value: d, label: DEST_LABEL[d] })),
            { title: 'FX-Ziele folgen nur den Makros' },
          ),
          knob('MENGE', C.mod, `mods.${i}.amt`, S.bip),
        );
        grid.append(slot);
      });
    },
    STIMME: () => {
      const src = section(pageEl, 'SUB · RAUSCHEN · FM', C.osc);
      const led = (path: string, label: string) => pick(label, path, onOff(path), { cycle: true });
      src.append(
        led('sub.on', 'SUB'),
        pick(
          'SUB FORM',
          'sub.shape',
          SUB_SHAPES.map((s) => ({ value: s, label: s === 'sine' ? 'SINUS' : s === 'tri' ? 'DREIECK' : 'RECHTECK' })),
          { cycle: true },
        ),
        pick(
          'SUB OKT',
          'sub.oct',
          [
            { value: -1, label: '-1' },
            { value: -2, label: '-2' },
          ],
          { cycle: true },
        ),
        knob('SUB', C.osc, 'sub.level', S.pct),
        led('noise.on', 'RAUSCHEN'),
        knob('FARBE', C.voice, 'noise.color', S.pct),
        knob('RAUSCHEN', C.voice, 'noise.level', S.pct),
        pick(
          'B → A',
          'fmMode',
          [
            { value: 'off', label: 'AUS' },
            { value: 'fm', label: 'FM' },
            { value: 'ring', label: 'RING' },
          ],
          { cycle: true, title: 'Oszillator B moduliert A: Frequenzmodulation oder Ringmodulation' },
        ),
        knob('MENGE', C.mod, 'fm', S.pct),
      );
      const v = section(pageEl, 'STIMMEN · AUSGANG', C.voice);
      v.append(
        pick(
          'MODUS',
          'mono',
          [
            { value: false, label: 'POLY' },
            { value: true, label: 'MONO' },
          ],
          { cycle: true, title: 'Mono: überlappende Noten gleiten (Legato mit GLIDE)' },
        ),
        knob('STIMMEN', C.voice, 'poly', S.poly),
        knob('GLIDE', C.lfo, 'glide', S.glide),
        knob('ANSCHLAG', C.mod, 'vel', S.pct),
        knob('PEGEL', '#d9534f', 'level', S.level),
      );
    },
    ARP: () => {
      const row = section(pageEl, 'ARPEGGIATOR', C.mod, 'arp.on');
      row.append(
        pick(
          'MODUS',
          'arp.mode',
          ARP_MODES.map((m) => ({ value: m, label: ARP_LABEL[m] })),
        ),
        pick(
          'RASTER',
          'arp.rate',
          SYNC.slice(1).map((s, i) => ({ value: i + 1, label: s.label })),
        ),
        knob('OKTAVEN', C.mod, 'arp.oct', S.arpOct),
        knob('LÄNGE', C.mod, 'arp.gate', S.gate),
        knob('SWING', C.mod, 'arp.swing', S.swing),
      );
      const hint = document.createElement('p');
      hint.className = 'kl-hint';
      hint.textContent = 'Gehaltene Tasten bzw. die Noten eines Clips werden im Songtempo gebrochen gespielt. Der Arpeggiator läuft auch in den MIDI-Clips.';
      pageEl.append(hint);
    },
    FX: () => {
      fxCat('DRIVE', 'fx.dist.on').append(knob('DRIVE', C.fx, 'fx.dist.drive', S.pct), knob('TON', C.fx, 'fx.dist.tone', S.pct), knob('MIX', C.fx, 'fx.dist.mix', S.pct));
      fxCat('CHORUS', 'fx.chorus.on').append(knob('TEMPO', C.lfo, 'fx.chorus.rate', S.pct), knob('TIEFE', C.lfo, 'fx.chorus.depth', S.pct), knob('MIX', C.fx, 'fx.chorus.mix', S.pct));
      fxCat('PHASER', 'fx.phaser.on').append(knob('TEMPO', C.lfo, 'fx.phaser.rate', S.pct), knob('TIEFE', C.lfo, 'fx.phaser.depth', S.pct), knob('RÜCKK.', C.fx, 'fx.phaser.fb', S.fb), knob('MIX', C.fx, 'fx.phaser.mix', S.pct));
      fxCat('DELAY', 'fx.delay.on').append(
        pick(
          'ZEIT',
          'fx.delay.sync',
          SYNC.slice(1).map((s, i) => ({ value: i + 1, label: s.label })),
        ),
        pick(
          'ART',
          'fx.delay.ping',
          [
            { value: true, label: 'PING-PONG' },
            { value: false, label: 'STEREO' },
          ],
          { cycle: true },
        ),
        knob('RÜCKK.', C.fx, 'fx.delay.fb', S.fb),
        knob('TON', C.fx, 'fx.delay.tone', S.pct),
        knob('MIX', C.fx, 'fx.delay.mix', S.pct),
      );
      fxCat('HALL', 'fx.reverb.on').append(knob('GRÖSSE', C.fx, 'fx.reverb.size', S.pct), knob('DÄMPF.', C.fx, 'fx.reverb.damp', S.pct), knob('MIX', C.fx, 'fx.reverb.mix', S.pct));
    },
  };

  // ---------- Preset-Browser ----------

  let browseCat: string = KOLOSS_PRESETS.find((p) => p.name === inst()?.preset)?.cat ?? (userPresets().some((p) => p.name === inst()?.preset) ? 'EIGENE' : 'BASS');

  const loadPreset = (pr: KolossPreset) => {
    const i = inst();
    if (!i) return;
    i.koloss = structuredClone(pr.p);
    i.preset = pr.name;
    say(`${pr.name} · ${pr.cat}`);
    changed();
    h.rebuild();
  };

  const browser = () => {
    pageEl.innerHTML = '';
    const cats = document.createElement('div');
    cats.className = 'kl-cats';
    const user = userPresets();
    for (const c of [...KOLOSS_CATEGORIES, 'EIGENE']) {
      const b = document.createElement('button');
      b.className = `pr-btn kl-cat${c === browseCat ? ' on' : ''}`;
      b.textContent = c;
      b.onclick = () => {
        browseCat = c;
        browser();
      };
      cats.append(b);
    }
    const list = document.createElement('div');
    list.className = 'kl-list';
    const items = browseCat === 'EIGENE' ? user : KOLOSS_PRESETS.filter((p) => p.cat === browseCat);
    for (const pr of items) {
      const b = document.createElement('button');
      b.className = `kl-item${pr.name === inst()?.preset ? ' on' : ''}`;
      b.textContent = pr.name;
      b.onclick = () => loadPreset(pr);
      list.append(b);
    }
    const save = document.createElement('button');
    save.className = 'kl-item kl-save';
    save.textContent = '＋ AKTUELLEN KLANG SPEICHERN';
    save.onclick = async () => {
      const cur = inst()?.preset ?? '';
      const name = await renameDialog('Preset speichern (gilt für alle Sessions)', user.some((p) => p.name === cur) ? cur : 'MEIN KLANG', 20);
      const p = k();
      if (!name || !p) return;
      saveUserPreset(name.trim().toUpperCase(), p);
      inst()!.preset = name.trim().toUpperCase();
      browseCat = 'EIGENE';
      say(`Gespeichert: ${name.trim().toUpperCase()}`);
      changed();
      h.rebuild();
    };
    if (browseCat === 'EIGENE') {
      list.append(save);
      for (const pr of user) {
        const del = document.createElement('button');
        del.className = 'kl-item kl-del';
        del.textContent = `✕ ${pr.name} löschen`;
        del.onclick = () => {
          deleteUserPreset(pr.name);
          say(`Gelöscht: ${pr.name}`);
          browser();
        };
        list.append(del);
      }
      if (!user.length) {
        const p = document.createElement('p');
        p.className = 'kl-hint';
        p.textContent = 'Noch keine eigenen Presets. Klang einstellen und hier speichern.';
        list.append(p);
      }
    }
    pageEl.append(cats, list);
  };

  // ---------- Seitentasten ----------

  const show = (pg: Page) => {
    page = pg;
    if (pg !== 'PRESETS') localStorage.setItem(PAGE_KEY, pg);
    for (const b of tabs.querySelectorAll<HTMLElement>('.kl-tab')) b.classList.toggle('on', b.dataset.page === pg);
    pageEl.innerHTML = '';
    pageEl.dataset.page = pg;
    if (pg === 'PRESETS') browser();
    else pages[pg]();
  };

  for (const pg of ['PRESETS', ...KOLOSS_PAGES] as Page[]) {
    const b = document.createElement('button');
    b.className = `pr-btn kl-tab${pg === 'PRESETS' ? ' kl-tab-presets' : ''}`;
    b.dataset.page = pg;
    b.textContent = pg === 'PRESETS' ? '☰ KLÄNGE' : pg;
    b.onclick = () => show(pg);
    tabs.append(b);
  }

  buildMacros();
  show(page);
}

/** Preset-Browser des KOLOSS direkt öffnen (PRESET-Taste im Kopf) */
export function showKolossPresets(body: HTMLElement): void {
  body.querySelector<HTMLElement>('.kl-tab-presets')?.click();
}

/** Nächstes/voriges Werkspreset (Pfeiltasten im Kopf) */
export function stepKolossPreset(current: string, dir: 1 | -1): KolossPreset {
  const all = [...KOLOSS_PRESETS, ...userPresets()];
  const i = all.findIndex((p) => p.name === current);
  return all[(i + dir + all.length) % all.length];
}
