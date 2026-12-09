// Kanal-Kompressor in der Oberfläche: schmales DYN-Modul mit GR-LED-Kette im Kanalzug und
// die große Dynamics-Ansicht (gleicher Rahmen wie die EQ-Ansicht).
import type { App } from '../app';
import {
  type ChannelComp,
  type CompParamId,
  COMP_PARAMS,
  GR_STEPS,
  autoMakeupDb,
  compCurveDb,
  createComp,
  formatParam,
  grLeds,
  paramFromNorm,
  paramToNorm,
} from '../comp';
import { type Track, shownTracks } from '../model';
import { RotaryKnob } from './controls';

/** Farbe einer GR-LED: die ersten gelb, die tiefen rot */
function ledClass(i: number): string {
  return GR_STEPS[i] >= 10 ? 'red' : 'yellow';
}

/** LED-Kette für die Pegelreduktion; Werte ändern das DOM nur, wenn sich etwas tut. */
export class GrMeter {
  readonly el: HTMLElement;
  private leds: HTMLElement[];
  private lit = -1;
  private shown = 0;

  constructor(cls: string, labels = false) {
    this.el = document.createElement('div');
    this.el.className = `gr-meter ${cls}`;
    this.leds = GR_STEPS.map((step, i) => {
      const led = document.createElement('i');
      led.className = ledClass(i);
      if (labels) led.dataset.db = String(step);
      return led;
    });
    this.el.append(...this.leds);
  }

  /** reductionDb positiv; dt in Sekunden für den Rücklauf der Anzeige */
  update(reductionDb: number, dt: number): void {
    // Schnell rauf, gemächlich runter, wie eine echte LED-Kette mit etwas Haltezeit
    this.shown = reductionDb >= this.shown ? reductionDb : Math.max(reductionDb, this.shown - dt * 30);
    const n = grLeds(this.shown);
    if (n === this.lit) return;
    this.lit = n;
    this.leds.forEach((l, i) => l.classList.toggle('on', i < n));
  }
}

// ---------- Kleines DYN-Modul im Kanalzug ----------

export class CompModule {
  readonly el: HTMLButtonElement;
  private led: HTMLElement;
  private gr: GrMeter;
  private key = '';

  constructor(onOpen: () => void) {
    this.el = document.createElement('button');
    this.el.className = 'dyn-module';
    this.el.setAttribute('aria-label', 'Kompressor öffnen');
    this.el.innerHTML = '<span class="dyn-module-label"><i class="led led-green"></i>DYN</span>';
    this.led = this.el.querySelector('.led')!;
    this.gr = new GrMeter('gr-strip');
    this.el.append(this.gr.el);
    this.el.onclick = onOpen;
  }

  update(c: ChannelComp): void {
    const key = `${c.on}${c.preEq}`;
    if (key === this.key) return;
    this.key = key;
    this.led.classList.toggle('on', c.on);
    this.el.classList.toggle('dyn-out', !c.on);
    this.el.classList.toggle('pre-eq', c.preEq);
  }

  meter(reductionDb: number, dt: number): void {
    this.gr.update(reductionDb, dt);
  }
}

// ---------- Kennlinien-Anzeige ----------

const IN_MIN = -48;

/** Zeichnet die statische Kennlinie (Eingang → Ausgang inkl. Make-up) im grünen Röhrenlook. */
export function drawCompCurve(canvas: HTMLCanvasElement, c: ChannelComp): void {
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
  // Quadratischer Plot, links ausgerichtet, damit 1:1 wirklich 45° ist
  const size = Math.min(w, h);
  const ox = (w - size) / 2;
  const x = (db: number) => ox + ((db - IN_MIN) / -IN_MIN) * size;
  const y = (db: number) => h - ((db - IN_MIN) / -IN_MIN) * size;

  g.lineWidth = 1;
  g.strokeStyle = 'rgba(99, 240, 255, 0.12)';
  g.beginPath();
  for (let db = IN_MIN + 12; db < 0; db += 12) {
    g.moveTo(Math.round(x(db)) + 0.5, 0);
    g.lineTo(Math.round(x(db)) + 0.5, h);
    g.moveTo(ox, Math.round(y(db)) + 0.5);
    g.lineTo(ox + size, Math.round(y(db)) + 0.5);
  }
  g.stroke();
  // 1:1-Diagonale
  g.strokeStyle = 'rgba(99, 240, 255, 0.3)';
  g.setLineDash([3, 3]);
  g.beginPath();
  g.moveTo(x(IN_MIN), y(IN_MIN));
  g.lineTo(x(0), y(0));
  g.stroke();
  g.setLineDash([]);

  // Schwellen-Markierung
  g.strokeStyle = 'rgba(255, 226, 61, 0.35)';
  g.beginPath();
  g.moveTo(Math.round(x(c.threshold)) + 0.5, 0);
  g.lineTo(Math.round(x(c.threshold)) + 0.5, h);
  g.stroke();

  g.fillStyle = 'rgba(99, 240, 255, 0.45)';
  g.font = '9px "Courier New", monospace';
  g.textBaseline = 'bottom';
  g.fillText('IN', ox + size - 14, h - 1);
  g.textBaseline = 'top';
  g.fillText('OUT', ox + 2, 1);

  const gain = c.on ? autoMakeupDb(c) + c.makeup : 0;
  const n = Math.max(32, Math.round(size / 2));
  g.beginPath();
  for (let i = 0; i < n; i++) {
    const inDb = IN_MIN + (i / (n - 1)) * -IN_MIN;
    const out = c.on ? compCurveDb(c, inDb) + gain : inDb;
    const py = Math.max(-2, Math.min(h + 2, y(out)));
    if (i === 0) g.moveTo(x(inDb), py);
    else g.lineTo(x(inDb), py);
  }
  g.strokeStyle = c.on ? '#63f0ff' : 'rgba(99, 240, 255, 0.35)';
  g.lineWidth = 2;
  g.shadowColor = c.on ? '#63f0ff' : 'transparent';
  g.shadowBlur = c.on ? 5 : 0;
  g.stroke();
  g.shadowBlur = 0;
}

// ---------- Große Dynamics-Ansicht ----------

interface KnobBinding {
  id: CompParamId;
  name: string;
  knob: RotaryKnob;
  value: HTMLElement;
}

// Abschnitte und Knopffarben der Frontplatte
const SECTIONS: { label: string; color: string; knobs: { id: CompParamId; label: string; name: string; size?: 'sm' }[] }[] = [
  { label: 'RATIO', color: '#45484d', knobs: [{ id: 'ratio', label: 'RATIO', name: 'RATIO' }] },
  { label: 'THRESHOLD', color: '#d9d9d4', knobs: [{ id: 'threshold', label: 'THRESH', name: 'THRESH' }] },
  {
    label: 'TIME',
    color: '#4a3a30',
    knobs: [
      { id: 'attack', label: 'ATTACK', name: 'ATTACK', size: 'sm' },
      { id: 'release', label: 'RELEASE', name: 'RELEASE', size: 'sm' },
    ],
  },
  { label: 'MAKE-UP', color: '#c8302a', knobs: [{ id: 'makeup', label: 'GAIN', name: 'MAKE-UP' }] },
];

export class CompPanel {
  readonly el: HTMLElement;
  private trackId: string | null = null;
  private bindings: KnobBinding[] = [];
  private curve: HTMLCanvasElement;
  private readout: HTMLElement;
  private inBtn: HTMLButtonElement;
  private preBtn: HTMLButtonElement;
  private nameEl: HTMLElement;
  private colorEl: HTMLElement;
  private gr: GrMeter;
  private touched: KnobBinding | null = null;
  private curveKey = '';

  constructor(private app: App) {
    this.el = document.createElement('div');
    this.el.className = 'eq-backdrop comp-backdrop hidden';
    this.el.innerHTML = `
      <div class="eq-panel comp-panel" role="dialog" aria-label="Kanal-Kompressor">
        <div class="eq-head">
          <button class="eq-nav" data-dir="-1" aria-label="Vorheriger Kanal">◀</button>
          <div class="eq-name"><span class="eq-color"></span><b></b></div>
          <button class="eq-nav" data-dir="1" aria-label="Nächster Kanal">▶</button>
          <div class="eq-model">BRIT CHANNEL DYNAMICS</div>
          <button class="eq-close" aria-label="Schließen">✕</button>
        </div>
        <div class="eq-body">
          <div class="eq-side">
            <div class="eq-screen"><canvas></canvas></div>
            <div class="lcd eq-readout"></div>
            <div class="eq-side-btns">
              <button class="hw-btn btn-eqin btn-dynin"><span>DYN IN</span></button>
              <button class="hw-btn btn-preeq"><span>PRE EQ</span></button>
              <button class="hw-btn btn-flat"><span>RESET</span></button>
            </div>
          </div>
          <div class="eq-bands comp-bands"></div>
          <div class="comp-gr"><div class="comp-gr-label">GR</div></div>
        </div>
      </div>`;
    this.curve = this.el.querySelector('.eq-screen canvas')!;
    this.readout = this.el.querySelector('.eq-readout')!;
    this.inBtn = this.el.querySelector('.btn-dynin')!;
    this.preBtn = this.el.querySelector('.btn-preeq')!;
    this.nameEl = this.el.querySelector('.eq-name b')!;
    this.colorEl = this.el.querySelector('.eq-color')!;
    this.gr = new GrMeter('gr-panel', true);
    this.el.querySelector('.comp-gr')!.append(this.gr.el);

    this.el.addEventListener('pointerdown', (e) => {
      if (e.target === this.el) this.close();
    });
    this.el.querySelector<HTMLButtonElement>('.eq-close')!.onclick = () => this.close();
    for (const b of this.el.querySelectorAll<HTMLButtonElement>('.eq-nav')) {
      b.onclick = () => this.step(Number(b.dataset.dir));
    }
    this.inBtn.onclick = () => this.edit((c) => (c.on = !c.on));
    this.preBtn.onclick = () => this.edit((c) => (c.preEq = !c.preEq));
    this.el.querySelector<HTMLButtonElement>('.btn-flat')!.onclick = () => {
      const t = this.track();
      if (!t) return;
      // Regler auf Grundstellung, IN und Reihenfolge bleiben
      t.comp = { ...createComp(), on: t.comp.on, preEq: t.comp.preEq };
      this.app.changed();
    };
    this.build();
  }

  get isOpen(): boolean {
    return this.trackId !== null;
  }

  open(trackId: string): void {
    this.trackId = trackId;
    this.el.classList.remove('hidden');
    this.curveKey = '';
    this.render();
  }

  close(): void {
    this.trackId = null;
    this.el.classList.add('hidden');
  }

  private track(): Track | undefined {
    return this.app.track(this.trackId);
  }

  private edit(fn: (c: ChannelComp) => void): void {
    const t = this.track();
    if (!t) return;
    fn(t.comp);
    this.app.changed();
  }

  private step(dir: number): void {
    const tracks = shownTracks(this.app.project).filter((t) => t.kind !== 'folder' || t.bus);
    const i = tracks.findIndex((t) => t.id === this.trackId);
    if (i < 0 || !tracks.length) return;
    this.trackId = tracks[(i + dir + tracks.length) % tracks.length].id;
    this.render();
  }

  private build(): void {
    const bands = this.el.querySelector<HTMLElement>('.comp-bands')!;
    for (const sec of SECTIONS) {
      const s = document.createElement('div');
      s.className = 'eq-band';
      s.style.setProperty('--band', sec.color);
      s.innerHTML = `<div class="eq-band-label">${sec.label}</div><div class="eq-band-ctrls"></div>`;
      const ctrls = s.querySelector<HTMLElement>('.eq-band-ctrls')!;
      bands.append(s);
      for (const k of sec.knobs) {
        const p = COMP_PARAMS[k.id];
        const ends: [string, string] | undefined = k.id === 'makeup' ? ['-', '+'] : undefined;
        const knob = new RotaryKnob({ label: k.label, color: sec.color, size: k.size, def: paramToNorm(k.id, p.def), ends });
        const wrap = document.createElement('div');
        wrap.className = 'eq-knob';
        const value = document.createElement('div');
        value.className = 'eq-value';
        wrap.append(knob.el, value);
        ctrls.append(wrap);
        const binding: KnobBinding = { id: k.id, name: k.name, knob, value };
        knob.onChange = (n) => this.edit((c) => (c[k.id] = paramFromNorm(k.id, n)));
        knob.onTouch = (active) => {
          this.touched = active ? binding : null;
          this.el.classList.toggle('adjusting', active);
          this.updateReadout();
        };
        this.bindings.push(binding);
      }
    }
  }

  private updateReadout(): void {
    const t = this.track();
    if (!t) return;
    const c = t.comp;
    this.readout.textContent = this.touched
      ? `${this.touched.name} ${formatParam(this.touched.id, c[this.touched.id])}`
      : `${c.on ? 'DYN IN' : 'DYN OUT'} · ${c.preEq ? 'PRE EQ' : 'POST EQ'}`;
  }

  render(): void {
    if (!this.isOpen) return;
    const t = this.track();
    if (!t) {
      this.close();
      return;
    }
    const c = t.comp;
    this.nameEl.textContent = t.name;
    this.colorEl.style.background = t.color;
    this.el.style.setProperty('--c', t.color);
    for (const b of this.bindings) {
      if (b !== this.touched) b.knob.set(paramToNorm(b.id, c[b.id]));
      b.value.textContent = formatParam(b.id, c[b.id]);
    }
    this.inBtn.classList.toggle('on', c.on);
    this.preBtn.classList.toggle('on', c.preEq);
    this.el.querySelector('.comp-panel')!.classList.toggle('eq-out', !c.on);
    this.updateReadout();
    const key = JSON.stringify(c) + this.curve.clientWidth + 'x' + this.curve.clientHeight;
    if (key !== this.curveKey) {
      this.curveKey = key;
      drawCompCurve(this.curve, c);
    }
  }

  /** GR-Meter der großen Ansicht animieren */
  tick(dt: number): void {
    if (!this.isOpen || !this.trackId) return;
    this.gr.update(this.app.engine.gainReduction(this.trackId), dt);
  }
}
