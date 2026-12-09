// Kanal-EQ in der Oberfläche: kleines EQ-Modul im Kanalzug und die große EQ-Ansicht
// ("Channel Zoom") mit farbcodierten Knöpfen zum Bedienen per Finger.
import type { App } from '../app';
import {
  type ChannelEq,
  type EqModelId,
  type Range,
  EQ_MODELS,
  EQ_MODEL_IDS,
  convertEq,
  createEq,
  eqResponseDb,
  eqSpec,
  formatGain,
  formatHz,
  fromNorm,
  isEqFlat,
  toNorm,
} from '../eq';
import { type Track, shownTracks } from '../model';
import { RotaryKnob } from './controls';

// ---------- Frequenzgang-Anzeige ----------

const F_MIN = 20;
const F_MAX = 20000;
const DB_RANGE = 18;

/** Zeichnet den Frequenzgang wie auf einem grünen Röhren-Display. */
export function drawEqCurve(canvas: HTMLCanvasElement, eq: ChannelEq, opts: { mini?: boolean } = {}): void {
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (!w || !h) return;
  const dpr = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const g = canvas.getContext('2d')!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  const x = (f: number) => (Math.log(f / F_MIN) / Math.log(F_MAX / F_MIN)) * w;
  const y = (db: number) => h / 2 - (db / DB_RANGE) * (h / 2 - 2);

  // Displayfarbe des Modells (Hex), Raster und Schrift als durchscheinende Varianten
  const col = eqSpec(eq).screen;
  // Raster: Dekaden und ±6/12 dB
  g.lineWidth = 1;
  g.strokeStyle = `${col}1f`;
  g.beginPath();
  for (const f of [50, 100, 200, 500, 1000, 2000, 5000, 10000]) {
    const px = Math.round(x(f)) + 0.5;
    g.moveTo(px, 0);
    g.lineTo(px, h);
  }
  if (!opts.mini) {
    for (const db of [-12, -6, 6, 12]) {
      const py = Math.round(y(db)) + 0.5;
      g.moveTo(0, py);
      g.lineTo(w, py);
    }
  }
  g.stroke();
  g.strokeStyle = `${col}4d`;
  g.beginPath();
  g.moveTo(0, Math.round(y(0)) + 0.5);
  g.lineTo(w, Math.round(y(0)) + 0.5);
  g.stroke();

  if (!opts.mini) {
    g.fillStyle = `${col}73`;
    g.font = '9px "Courier New", monospace';
    g.textBaseline = 'bottom';
    for (const [f, t] of [[100, '100'], [1000, '1k'], [10000, '10k']] as const) g.fillText(t, x(f) + 2, h - 1);
    g.textBaseline = 'middle';
    for (const db of [-12, 12]) g.fillText(db > 0 ? `+${db}` : `${db}`, 2, y(db));
  }

  // Kurve
  const n = Math.max(32, Math.round(w / 2));
  const freqs = new Float32Array(n);
  for (let i = 0; i < n; i++) freqs[i] = F_MIN * Math.pow(F_MAX / F_MIN, i / (n - 1));
  const db = eqResponseDb(eq, freqs);
  const on = eq.on;
  g.beginPath();
  for (let i = 0; i < n; i++) {
    const px = (i / (n - 1)) * w;
    const py = y(Math.max(-DB_RANGE * 1.2, Math.min(DB_RANGE * 1.2, db[i])));
    if (i === 0) g.moveTo(px, py);
    else g.lineTo(px, py);
  }
  g.strokeStyle = on ? col : `${col}59`;
  g.lineWidth = opts.mini ? 1.3 : 2;
  g.shadowColor = on ? col : 'transparent';
  g.shadowBlur = on ? 5 : 0;
  g.stroke();
  g.shadowBlur = 0;
  if (on) {
    g.lineTo(w, y(0));
    g.lineTo(0, y(0));
    g.closePath();
    g.fillStyle = `${col}14`;
    g.fill();
  }
}

// ---------- Kleines EQ-Modul im Kanalzug ----------

/** Antippbares Mini-Display im Kanalzug; öffnet die große EQ-Ansicht. */
export class EqModule {
  readonly el: HTMLButtonElement;
  private canvas: HTMLCanvasElement;
  private led: HTMLElement;
  private key = '';
  private eq: ChannelEq | null = null;

  constructor(onOpen: () => void) {
    this.el = document.createElement('button');
    this.el.className = 'eq-module';
    this.el.setAttribute('aria-label', 'EQ öffnen');
    this.el.innerHTML = '<span class="eq-module-label"><i class="led led-green"></i>EQ</span>';
    this.led = this.el.querySelector('.led')!;
    this.canvas = document.createElement('canvas');
    this.el.append(this.canvas);
    this.el.onclick = onOpen;
    // Größe ändert sich (Narrow Mix, Drehen, Mixer erst sichtbar): neu zeichnen. Die Größe nicht
    // in update() abfragen: Das erzwingt bei jedem Rendern des Mixers ein Layout je Kanalzug.
    if (typeof ResizeObserver !== 'undefined') {
      new ResizeObserver(() => {
        if (this.eq) drawEqCurve(this.canvas, this.eq, { mini: true });
      }).observe(this.canvas);
    }
  }

  update(eq: ChannelEq): void {
    const key = JSON.stringify(eq);
    if (key === this.key) return;
    this.key = key;
    this.eq = eq;
    // LED nur an, wenn der EQ wirklich eingreift
    this.led.classList.toggle('on', !isEqFlat(eq));
    this.el.classList.toggle('eq-out', !eq.on);
    this.el.dataset.model = eq.model;
    drawEqCurve(this.canvas, eq, { mini: true });
  }
}

// ---------- Große EQ-Ansicht ----------

interface KnobBinding {
  knob: RotaryKnob;
  value: HTMLElement;
  /** Liest den Wert aus dem EQ und gibt ihn normiert zurück */
  read: (eq: ChannelEq) => number;
  /** Schreibt einen normierten Wert in den EQ */
  write: (eq: ChannelEq, n: number) => void;
  /** Klartext für die Wertanzeige */
  text: (eq: ChannelEq) => string;
  name: string;
}

export class EqPanel {
  readonly el: HTMLElement;
  private trackId: string | null = null;
  private model = '';
  private bindings: KnobBinding[] = [];
  private bellBtns: { btn: HTMLButtonElement; index: number }[] = [];
  private bandsEl: HTMLElement;
  private curve: HTMLCanvasElement;
  private readout: HTMLElement;
  private inBtn: HTMLButtonElement;
  private nameEl: HTMLElement;
  private colorEl: HTMLElement;
  private modelEl: HTMLElement;
  private touched: KnobBinding | null = null;

  constructor(private app: App) {
    this.el = document.createElement('div');
    this.el.className = 'eq-backdrop hidden';
    this.el.innerHTML = `
      <div class="eq-panel" role="dialog" aria-label="Kanal-EQ">
        <div class="eq-head">
          <button class="eq-nav" data-dir="-1" aria-label="Vorheriger Kanal">◀</button>
          <div class="eq-name"><span class="eq-color"></span><b></b></div>
          <button class="eq-nav" data-dir="1" aria-label="Nächster Kanal">▶</button>
          <div class="eq-model"></div>
          <div class="eq-models" role="group" aria-label="EQ-Modell">${EQ_MODEL_IDS.map(
            (id) => `<button class="eq-model-btn" data-model="${id}">${EQ_MODELS[id].short}</button>`,
          ).join('')}</div>
          <button class="eq-close" aria-label="Schließen">✕</button>
        </div>
        <div class="eq-body">
          <div class="eq-side">
            <div class="eq-screen"><canvas></canvas></div>
            <div class="lcd eq-readout"></div>
            <div class="eq-side-btns">
              <button class="hw-btn btn-eqin"><span>EQ IN</span></button>
              <button class="hw-btn btn-flat"><span>FLAT</span></button>
            </div>
          </div>
          <div class="eq-bands"></div>
        </div>
      </div>`;
    this.bandsEl = this.el.querySelector('.eq-bands')!;
    this.curve = this.el.querySelector('.eq-screen canvas')!;
    this.readout = this.el.querySelector('.eq-readout')!;
    this.inBtn = this.el.querySelector('.btn-eqin')!;
    this.nameEl = this.el.querySelector('.eq-name b')!;
    this.colorEl = this.el.querySelector('.eq-color')!;
    this.modelEl = this.el.querySelector('.eq-model')!;

    this.el.addEventListener('pointerdown', (e) => {
      if (e.target === this.el) this.close();
    });
    this.el.querySelector<HTMLButtonElement>('.eq-close')!.onclick = () => this.close();
    for (const b of this.el.querySelectorAll<HTMLButtonElement>('.eq-nav')) {
      b.onclick = () => this.step(Number(b.dataset.dir));
    }
    this.inBtn.onclick = () => {
      const t = this.track();
      if (!t) return;
      t.eq.on = !t.eq.on;
      this.app.changed();
    };
    for (const b of this.el.querySelectorAll<HTMLButtonElement>('.eq-model-btn')) {
      b.onclick = () => this.setModel(b.dataset.model as EqModelId);
    }
    this.el.querySelector<HTMLButtonElement>('.btn-flat')!.onclick = () => {
      const t = this.track();
      if (!t) return;
      // Alles auf Neutral, EQ IN bleibt wie es ist
      t.eq = { ...createEq(t.eq.model), on: t.eq.on };
      this.app.changed();
    };
  }

  get isOpen(): boolean {
    return this.trackId !== null;
  }

  open(trackId: string): void {
    this.trackId = trackId;
    this.el.classList.remove('hidden');
    this.render();
  }

  close(): void {
    this.trackId = null;
    this.el.classList.add('hidden');
  }

  /** Anderes EQ-Modell für diesen Kanal; Einstellungen werden sinnvoll übernommen (rückgängig machbar). */
  private setModel(model: EqModelId): void {
    const t = this.track();
    if (!t || t.eq.model === model || !EQ_MODELS[model]) return;
    t.eq = convertEq(t.eq, model);
    this.app.changed();
  }

  private track(): Track | undefined {
    return this.app.track(this.trackId);
  }

  private step(dir: number): void {
    const tracks = shownTracks(this.app.project).filter((t) => t.kind !== 'folder' || t.bus);
    const i = tracks.findIndex((t) => t.id === this.trackId);
    if (i < 0 || !tracks.length) return;
    this.trackId = tracks[(i + dir + tracks.length) % tracks.length].id;
    this.render();
  }

  /** Baut die Bänder passend zum EQ-Modell auf. */
  private build(eq: ChannelEq): void {
    const spec = eqSpec(eq);
    this.model = spec.id;
    this.modelEl.textContent = spec.name;
    // Frontplatte des Modells (Farben per CSS)
    this.el.querySelector<HTMLElement>('.eq-panel')!.dataset.model = spec.id;
    for (const b of this.el.querySelectorAll<HTMLButtonElement>('.eq-model-btn')) {
      b.classList.toggle('on', b.dataset.model === spec.id);
    }
    this.bandsEl.innerHTML = '';
    this.bindings = [];
    this.bellBtns = [];

    const section = (label: string, color: string) => {
      const s = document.createElement('div');
      s.className = 'eq-band';
      s.style.setProperty('--band', color);
      s.innerHTML = `<div class="eq-band-label">${label}</div><div class="eq-band-ctrls"></div>`;
      this.bandsEl.append(s);
      return s.querySelector<HTMLElement>('.eq-band-ctrls')!;
    };

    const addKnob = (
      parent: HTMLElement,
      name: string,
      knob: RotaryKnob,
      b: Omit<KnobBinding, 'knob' | 'value' | 'name'>,
    ) => {
      const wrap = document.createElement('div');
      wrap.className = 'eq-knob';
      const value = document.createElement('div');
      value.className = 'eq-value';
      wrap.append(knob.el, value);
      parent.append(wrap);
      const binding: KnobBinding = { knob, value, name, ...b };
      knob.onChange = (n) => {
        const t = this.track();
        if (!t) return;
        binding.write(t.eq, n);
        this.app.changed();
      };
      knob.onTouch = (active) => {
        this.touched = active ? binding : null;
        this.el.classList.toggle('adjusting', active);
        this.updateReadout();
      };
      this.bindings.push(binding);
    };

    // Hochpass: ganz links = aus
    const hpf = spec.hpf;
    const lpf = spec.lpf;
    const hpfSec = section(lpf ? 'FILTERS' : 'HPF', hpf.color);
    const hpfLog = (eq2: ChannelEq) => (eq2.hpf > 0 ? 0.04 + 0.96 * toNorm(eq2.hpf, hpf, true) : 0);
    addKnob(hpfSec, 'HPF', new RotaryKnob({ label: lpf ? 'HPF' : 'FREQ', color: hpf.color, def: 0 }), {
      read: hpfLog,
      write: (e, n) => {
        e.hpf = n < 0.04 ? 0 : Math.round(fromNorm((n - 0.04) / 0.96, hpf, true));
      },
      text: (e) => (e.hpf > 0 ? `${formatHz(e.hpf)} Hz` : 'OUT'),
    });
    if (lpf) {
      // Tiefpass: ganz rechts = aus
      addKnob(hpfSec, 'LPF', new RotaryKnob({ label: 'LPF', color: lpf.color, def: 1 }), {
        read: (e) => (e.lpf > 0 ? 0.96 * toNorm(e.lpf, lpf, true) : 1),
        write: (e, n) => {
          e.lpf = n > 0.96 ? 0 : Math.round(fromNorm(n / 0.96, lpf, true));
        },
        text: (e) => (e.lpf > 0 ? `${formatHz(e.lpf)} Hz` : 'OUT'),
      });
      hpfSec.classList.add('eq-filters');
    }

    spec.bands.forEach((band, i) => {
      const sec = section(band.label, band.color);
      const g: Range = band.gain;
      addKnob(sec, `${band.label} GAIN`, new RotaryKnob({ label: 'GAIN', color: band.color, def: toNorm(g.def, g, false), detent: true, ends: ['-', '+'] }), {
        read: (e) => toNorm(e.bands[i].gain, g, false),
        write: (e, n) => {
          e.bands[i].gain = Math.round(fromNorm(n, g, false) * 10) / 10;
        },
        text: (e) => `${formatGain(e.bands[i].gain)} dB`,
      });
      const f: Range = band.freq;
      addKnob(sec, `${band.label} FREQ`, new RotaryKnob({ label: 'FREQ', color: band.color, size: 'sm', def: toNorm(f.def, f, true) }), {
        read: (e) => toNorm(e.bands[i].freq, f, true),
        write: (e, n) => {
          e.bands[i].freq = Math.round(fromNorm(n, f, true));
        },
        text: (e) => `${formatHz(e.bands[i].freq)} Hz`,
      });
      if (band.q) {
        const q = band.q;
        addKnob(sec, `${band.label} Q`, new RotaryKnob({ label: 'Q', color: band.color, size: 'sm', def: toNorm(q.def, q, true) }), {
          read: (e) => toNorm(e.bands[i].q, q, true),
          write: (e, n) => {
            e.bands[i].q = Math.round(fromNorm(n, q, true) * 100) / 100;
          },
          text: (e) => `Q ${e.bands[i].q.toFixed(2)}`,
        });
      }
      if (band.bellQ) {
        const btn = document.createElement('button');
        btn.className = 'hw-btn btn-bell';
        btn.innerHTML = '<span>BELL</span>';
        btn.onclick = () => {
          const t = this.track();
          if (!t) return;
          t.eq.bands[i].bell = !t.eq.bands[i].bell;
          this.app.changed();
        };
        sec.append(btn);
        this.bellBtns.push({ btn, index: i });
      }
    });
  }

  /** Großes Display: beim Drehen der Wert, sonst der Zustand des EQ */
  private updateReadout(): void {
    const t = this.track();
    if (!t) return;
    this.readout.textContent = this.touched ? `${this.touched.name} ${this.touched.text(t.eq)}` : t.eq.on ? 'EQ IN' : 'EQ OUT';
  }

  render(): void {
    if (!this.isOpen) return;
    const t = this.track();
    if (!t) {
      this.close();
      return;
    }
    if (this.model !== t.eq.model) this.build(t.eq);
    this.nameEl.textContent = t.name;
    this.colorEl.style.background = t.color;
    this.el.style.setProperty('--c', t.color);
    for (const b of this.bindings) {
      // Den Knopf unter dem Finger nicht zurücksetzen (Rundung beim Speichern)
      if (b !== this.touched) b.knob.set(b.read(t.eq));
      b.value.textContent = b.text(t.eq);
    }
    for (const { btn, index } of this.bellBtns) btn.classList.toggle('on', t.eq.bands[index].bell);
    this.inBtn.classList.toggle('on', t.eq.on);
    this.el.querySelector('.eq-panel')!.classList.toggle('eq-out', !t.eq.on);
    this.updateReadout();
    drawEqCurve(this.curve, t.eq);
  }
}
