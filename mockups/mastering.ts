// Entwürfe für die große Mastering-Konsole (nur Mockups, kein App-Code). Baut die Bildschirme mit
// den echten Bedienelementen (VU, Drehregler, Fader, GR-Zeiger) und dem echten Stylesheet nach.
// Aufruf: /mockups/mastering.html?v=a|b&f=land|port|desk
import '../src/styles.css';
import './mastering.css';
import { Fader, RotaryKnob, VuMeter } from '../src/ui/controls';
import { GrNeedle } from '../src/ui/master';

const q = new URLSearchParams(location.search);
const variant = q.get('v') ?? 'a';
const form = q.get('f') ?? 'land';
document.body.dataset.variant = variant;
document.body.dataset.form = form;
const app = document.getElementById('app')!;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', html = ''): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html) e.innerHTML = html;
  return e;
}

// ---------------------------------------------------------------- Bausteine

type Size = 'xs' | 'sm' | 'md' | 'lg';

interface KnobOpts {
  label: string;
  n: number;
  color: string;
  value?: string;
  size?: Size;
  ends?: [string, string];
  /** Rastpositionen rund um den Knopf (Mastering-Stufenschalter) */
  scale?: string[];
}

function knob(o: KnobOpts): HTMLElement {
  const wrap = h('div', `mc-knob mc-k-${o.size ?? 'sm'}${o.scale ? ' mc-scaled' : ''}`);
  const k = new RotaryKnob({ label: o.label, color: o.color, size: 'sm', def: 0.5, ends: o.ends });
  k.set(o.n);
  if (o.scale) {
    const body = k.el.querySelector('.rotary-body')!;
    const ring = h('div', 'mc-scale');
    o.scale.forEach((s, i) => {
      const a = (-135 + (i * 270) / (o.scale!.length - 1)) * (Math.PI / 180);
      const sp = h('span', '', s);
      sp.style.left = `${50 + Math.sin(a) * 66}%`;
      sp.style.top = `${50 - Math.cos(a) * 66}%`;
      ring.append(sp);
    });
    body.append(ring);
  }
  wrap.append(k.el);
  if (o.value) wrap.append(h('div', 'mc-val', o.value));
  return wrap;
}

function btn(label: string, kind: string, on = false): HTMLElement {
  return h('button', `hw-btn mc-btn mc-${kind}${on ? ' on' : ''}`, `<span>${label}</span>`);
}

function mod(title: string, color: string, cls: string, ...kids: (HTMLElement | string)[]): HTMLElement {
  const m = h('section', `mc-mod ${cls}`);
  m.style.setProperty('--band', color);
  m.append(h('div', 'mc-mod-label', title));
  const body = h('div', 'mc-mod-body');
  for (const k of kids) body.append(typeof k === 'string' ? h('div', '', k) : k);
  m.append(body);
  return m;
}

const VU_MIN = -20;
const VU_MAX = 3;
function vuAngle(vu: number): number {
  const frac = Math.pow(10, Math.max(VU_MIN - 5, vu) / 20) / Math.pow(10, VU_MAX / 20);
  const minFrac = Math.pow(10, VU_MIN / 20) / Math.pow(10, VU_MAX / 20);
  const f = (frac - minFrac) / (1 - minFrac);
  return (-50 + f * 100) * (Math.PI / 180);
}

const vus: [VuMeter, number][] = [];
function vu(label: string, level: number, peak = false): HTMLElement {
  const m = new VuMeter(label);
  vus.push([m, level]);
  m.el.classList.add('mc-vu');
  if (peak) m.el.querySelector('.peak-led')!.classList.add('on');
  return m.el;
}

const grs: [GrNeedle, number][] = [];
function grNeedle(label: string, gr: number): HTMLElement {
  const g = new GrNeedle(true);
  grs.push([g, gr]);
  const w = h('div', 'mc-gr');
  w.append(g.el, h('div', 'mc-gr-label', label));
  return w;
}

/** Lautheitsanzeige nach EBU R128 als VFD-Display */
function lufs(big = false): HTMLElement {
  const el = h('div', `lcd mc-lufs${big ? ' mc-lufs-big' : ''}`);
  // Zielbalken -24 … -6 LUFS, Ziel -14
  const pos = (v: number) => ((v + 24) / 18) * 100;
  el.innerHTML = `
    <div class="mc-lufs-main"><small>INTEGRATED</small><b>-14.2</b><span>LUFS</span></div>
    <div class="mc-lufs-row">
      <span><small>M</small>-12.9</span><span><small>S</small>-13.7</span><span><small>LRA</small>5.8</span><span class="mc-tpv"><small>TP</small>-1.1</span>
    </div>
    <div class="mc-target">
      <div class="mc-target-bar"><i style="width:${pos(-14.2)}%"></i><b style="left:${pos(-14)}%"></b></div>
      <div class="mc-target-scale"><span>-24</span><span>-18</span><span>-14</span><span>-9</span><span>-6</span></div>
    </div>`;
  return el;
}

/** Korrelationsgradmesser -1 … +1 als LED-Kette */
function corr(vertical = false): HTMLElement {
  const el = h('div', `mc-corr${vertical ? ' vert' : ''}`);
  const leds = Array.from({ length: 21 }, (_, i) => {
    const v = -1 + i * 0.1;
    const on = Math.abs(v - 0.6) < 0.16;
    const cls = v < -0.05 ? 'red' : v < 0.25 ? 'yellow' : 'green';
    return `<i class="${cls}${on ? ' on' : ''}"></i>`;
  }).join('');
  el.innerHTML = `<div class="mc-corr-leds">${leds}</div><div class="mc-corr-scale"><span>-1</span><span>0</span><span>+1</span></div><div class="mc-corr-label">PHASE</div>`;
  return el;
}

/** Ausgangs-LED-Kette L/R (Peak) */
function outMeter(): HTMLElement {
  const el = h('div', 'mc-outmeter');
  const steps = [-60, -48, -40, -34, -30, -26, -22, -18, -15, -12, -10, -8, -6, -5, -4, -3, -2, -1, -0.5, 0];
  for (const [ci, lvl] of [[0, -1.3], [1, -1.6]] as const) {
    const col = h('div', 'mc-out-col');
    if (ci === 0) col.dataset.label = 'L';
    else col.dataset.label = 'R';
    for (const s of [...steps].reverse()) {
      const cls = s >= -3 ? 'red' : s >= -12 ? 'yellow' : 'green';
      col.append(h('i', `${cls}${lvl >= s ? ' on' : ''}`));
    }
    el.append(col);
  }
  el.append(h('div', 'mc-out-scale', ['0', '3', '6', '12', '18', '30', '60'].map((s) => `<span>${s}</span>`).join('')));
  return el;
}

function fader(db: number): HTMLElement {
  const f = new Fader({ master: true });
  f.setDb(db);
  return f.el;
}

// ---------------------------------------------------------------- Module (beide Varianten)

const BANDS = [
  { n: 'LOW', g: 1, f: '60 Hz', fn: 0.25, ch: 'M+S', c: '#b5762f', shelf: true },
  { n: 'LO MID', g: -1.5, f: '250 Hz', fn: 0.4, ch: 'MID', c: '#5b8a3a' },
  { n: 'HI MID', g: 0.5, f: '3.2 kHz', fn: 0.55, ch: 'M+S', c: '#3b78a8' },
  { n: 'HIGH', g: 1.5, f: '12 kHz', fn: 0.7, ch: 'SIDE', c: '#a8436f', shelf: true },
];

const fmtDb = (v: number) => `${v > 0 ? '+' : ''}${v.toFixed(1)} dB`;

function eqBand(b: (typeof BANDS)[number], size: Size, scale: boolean): HTMLElement {
  const col = h('div', 'mc-band');
  col.append(h('div', 'mc-band-name', b.n + (b.shelf ? ' <i>⌐</i>' : '')));
  col.append(
    knob({
      label: 'GAIN',
      n: (b.g + 6) / 12,
      color: b.c,
      size,
      value: fmtDb(b.g),
      scale: scale ? ['-6', '-4', '-2', '0', '+2', '+4', '+6'] : undefined,
    }),
  );
  col.append(knob({ label: 'FREQ', n: b.fn, color: '#8b8f94', size: size === 'lg' ? 'md' : 'xs', value: b.f }));
  const chip = h('button', `mc-chip ${b.ch === 'MID' ? 'mid' : b.ch === 'SIDE' ? 'side' : ''}`, b.ch);
  col.append(chip);
  return col;
}

function eqModule(size: Size = 'sm', scale = false, curve = false): HTMLElement {
  const body: HTMLElement[] = [];
  const bands = h('div', 'mc-bands');
  const hpf = h('div', 'mc-band mc-band-hpf');
  hpf.append(h('div', 'mc-band-name', 'HPF'));
  hpf.append(knob({ label: 'FREQ', n: 0.15, color: '#8b8f94', size: size === 'lg' ? 'md' : 'xs', value: '25 Hz' }));
  hpf.append(btn('IN', 'in', true));
  bands.append(hpf);
  for (const b of BANDS) bands.append(eqBand(b, size, scale));
  if (curve) body.push(eqCurve());
  body.push(bands);
  const foot = h('div', 'mc-foot');
  foot.append(btn('IN', 'in', true), h('div', 'mc-foot-txt', 'M/S je Band · ±6 dB'));
  body.push(foot);
  return mod('M/S MASTER EQ', '#3f5f7a', 'mc-eq', ...body);
}

function eqCurve(): HTMLElement {
  const c = h('canvas', 'mc-eqcurve lcd');
  requestAnimationFrame(() => {
    const w = c.clientWidth, hh = c.clientHeight, dpr = devicePixelRatio;
    c.width = w * dpr;
    c.height = hh * dpr;
    const g = c.getContext('2d')!;
    g.scale(dpr, dpr);
    g.strokeStyle = 'rgba(99,240,255,0.12)';
    for (const f of [0.15, 0.3, 0.45, 0.6, 0.75, 0.9]) {
      g.beginPath();
      g.moveTo(f * w, 0);
      g.lineTo(f * w, hh);
      g.stroke();
    }
    g.beginPath();
    g.moveTo(0, hh / 2);
    g.lineTo(w, hh / 2);
    g.stroke();
    const curve = (gains: number[], color: string) => {
      g.strokeStyle = color;
      g.shadowColor = color;
      g.shadowBlur = 5;
      g.lineWidth = 1.6;
      g.beginPath();
      for (let x = 0; x <= w; x++) {
        const f = x / w;
        let db = gains[0] / (1 + Math.exp((f - 0.22) / 0.04)) + gains[3] / (1 + Math.exp(-(f - 0.78) / 0.05));
        db += gains[1] * Math.exp(-Math.pow((f - 0.38) / 0.08, 2)) + gains[2] * Math.exp(-Math.pow((f - 0.62) / 0.1, 2));
        db -= 8 * Math.exp(-f / 0.03);
        const y = hh / 2 - (db / 8) * (hh / 2 - 3);
        if (x === 0) g.moveTo(x, y);
        else g.lineTo(x, y);
      }
      g.stroke();
    };
    curve([1, -1.5, 0.5, 0], '#ffb02e'); // MID
    curve([1, 0, 0.5, 1.5], '#63f0ff'); // SIDE
    g.shadowBlur = 0;
    g.font = 'bold 9px Arial';
    g.fillStyle = '#ffb02e';
    g.fillText('MID', 6, 12);
    g.fillStyle = '#63f0ff';
    g.fillText('SIDE', 32, 12);
  });
  return c;
}

function compKnobs(size: Size, scale = false): HTMLElement {
  const k = h('div', 'mc-knobs mc-comp-knobs');
  k.append(
    knob({ label: 'THRESH', n: 0.6, color: '#d8d8d2', size, value: '-12.0 dB', scale: scale ? ['-30', '-20', '-10', '0'] : undefined }),
    knob({ label: 'RATIO', n: 0, color: '#3a3a3a', size, value: '2:1', scale: scale ? ['2', '4', '10'] : undefined }),
    knob({ label: 'ATTACK', n: 0.8, color: '#5a3a2a', size, value: '10 ms', scale: scale ? ['.1', '.3', '1', '3', '10', '30'] : undefined }),
    knob({ label: 'RELEASE', n: 1, color: '#5a3a2a', size, value: 'AUTO', scale: scale ? ['.1', '.3', '.6', '1.2', 'A'] : undefined }),
    knob({ label: 'MAKE-UP', n: 0.13, color: '#c8201b', size, value: '+2.0 dB' }),
    knob({ label: 'MIX', n: 1, color: '#8b8f94', size, value: '100 %' }),
  );
  return k;
}

function compModule(size: Size = 'sm', needle = false, scale = false): HTMLElement {
  const kids: HTMLElement[] = [];
  if (needle) kids.push(grNeedle('BUS GR', 2.5));
  kids.push(compKnobs(size, scale));
  const foot = h('div', 'mc-foot');
  foot.append(btn('IN', 'in', true), btn('SC HPF', 'sc', true), btn('FX RACK', 'fx'));
  kids.push(foot);
  return mod('BUS COMPRESSOR', '#45484d', 'mc-comp', ...kids);
}

function stereoModule(size: Size = 'sm'): HTMLElement {
  const k = h('div', 'mc-knobs');
  k.append(
    knob({ label: 'WIDTH', n: 0.575, color: '#4a6a8a', size, value: '115 %' }),
    knob({ label: 'BASS MONO', n: 0.6, color: '#4a6a8a', size, value: '120 Hz' }),
  );
  const foot = h('div', 'mc-foot');
  foot.append(btn('IN', 'in', true), btn('MONO', 'mono'));
  return mod('STEREO', '#4a6a8a', 'mc-stereo', k, foot);
}

function limiterModule(size: Size = 'sm', grLeds = false): HTMLElement {
  const k = h('div', 'mc-knobs');
  k.append(
    knob({ label: 'GAIN', n: 0.375, color: '#c8201b', size, value: '+4.5 dB' }),
    knob({ label: 'CEILING', n: 0.83, color: '#d8d8d2', size, value: '-1.0 dBTP' }),
  );
  const kids: HTMLElement[] = [k];
  if (grLeds) kids.push(limitLeds());
  const foot = h('div', 'mc-foot');
  foot.append(btn('IN', 'in', true), h('div', 'mc-tp', '<i class="led on"></i>TRUE PEAK'));
  kids.push(foot);
  return mod('LIMITER', '#8a2a24', 'mc-limit', ...kids);
}

function limitLeds(): HTMLElement {
  const el = h('div', 'mc-limleds');
  for (const db of [1, 2, 3, 6, 9, 12]) el.append(h('i', `${db >= 6 ? 'red' : 'yellow'}${db <= 2 ? ' on' : ''}`, `<span>${db}</span>`));
  return el;
}

function inputModule(size: Size = 'sm'): HTMLElement {
  const k = h('div', 'mc-knobs');
  k.append(knob({ label: 'TRIM', n: 0.5, color: '#d8d8d2', size, value: '0.0 dB' }));
  const foot = h('div', 'mc-foot mc-foot-col');
  foot.append(btn('Ø L', 'sc'), btn('Ø R', 'sc'));
  return mod('INPUT', '#5a5a52', 'mc-input', k, foot);
}

function outputModule(): HTMLElement {
  const m = h('section', 'mc-mod mc-output');
  m.style.setProperty('--band', '#d8d0b8');
  m.append(h('div', 'mc-mod-label', 'OUTPUT'));
  const body = h('div', 'mc-mod-body');
  const row = h('div', 'mc-out-row');
  row.append(fader(-0.0), outMeter());
  body.append(row, h('div', 'lcd mc-out-val', '0.0'));
  m.append(body);
  return m;
}

// ---------------------------------------------------------------- Kopfleiste

const SVG = {
  start: '<svg viewBox="0 0 24 24"><rect x="4" y="5" width="2.5" height="14"></rect><path d="M20 5v14L8 12z"></path></svg>',
  stop: '<svg viewBox="0 0 24 24"><rect x="5" y="5" width="14" height="14"></rect></svg>',
  play: '<svg viewBox="0 0 24 24"><path d="M6 4v16l14-8z"></path></svg>',
  loop: '<svg viewBox="0 0 24 24"><path d="M7 7h9l-2-2 1.4-1.4L20 8l-4.6 4.4L14 11l2-2H7a2 2 0 00-2 2v1H3v-1a4 4 0 014-4zm10 10H8l2 2-1.4 1.4L4 16l4.6-4.4L10 13l-2 2h9a2 2 0 002-2v-1h2v1a4 4 0 01-4 4z"></path></svg>',
};

function header(compact = false): HTMLElement {
  const bar = h('header', 'mc-head');
  bar.innerHTML = `
    <button class="seg-btn mc-back">◀ MIX</button>
    <div class="mc-brand"><b>MASTERING</b><span>CONSOLE</span></div>
    <div class="transport mc-transport">
      ${compact ? '' : `<button class="tp">${SVG.start}</button>`}
      <button class="tp">${SVG.stop}</button>
      <button class="tp tp-play on">${SVG.play}</button>
      <button class="tp on mc-loop">${SVG.loop}</button>
    </div>
    <div class="counter lcd mc-counter"><div class="counter-main">  2:41.3</div></div>
    <button class="lcd mc-preset"><small>ZIEL</small>STREAMING -14</button>
    <div class="mc-ab"><button class="hw-btn mc-btn mc-ab-btn on"><span>A</span></button><button class="hw-btn mc-btn mc-ab-btn"><span>B</span></button><button class="hw-btn mc-btn mc-cmp"><span>VERGLEICH</span></button></div>
    <button class="eq-close mc-close" aria-label="Schließen">✕</button>`;
  return bar;
}

// ---------------------------------------------------------------- Variante A: Mastering-Pult

function consoleA(): void {
  const desk = form === 'desk';
  const port = form === 'port';
  const root = h('div', 'mc-root mc-a');
  if (desk) root.append(osTitle());
  root.append(header(port));

  // Meterbridge
  const bridge = h('div', 'mc-bridge');
  const vuBox = h('div', 'mc-vubox');
  vuBox.append(vu('L', -1), vu('R', -2.2));
  const lufsBox = h('div', 'mc-lufsbox');
  lufsBox.append(lufs(desk));
  if (!desk) lufsBox.append(corr());
  const grBox = h('div', 'mc-grbox');
  grBox.append(grNeedle('BUS COMP', 2.5), grNeedle('LIMITER', 1.8));
  if (desk) {
    const scope = h('div', 'mc-scopes');
    scope.append(spectrum(), history(), corr());
    bridge.append(vuBox, lufsBox, scope);
  } else bridge.append(vuBox, lufsBox, grBox);
  root.append(bridge);

  // Pult
  const deskEl = h('div', 'mc-desk');
  const size: Size = desk ? 'lg' : 'sm';
  if (port) {
    const scroll = h('div', 'mc-scroll');
    scroll.append(eqModule('sm'), compModule('sm'), stereoModule('sm'), limiterModule('sm'), inputModule('sm'));
    deskEl.append(h('div', 'mc-cheek'), scroll, outputModule());
  } else {
    deskEl.append(
      h('div', 'mc-cheek'),
      inputModule(size),
      eqModule(size, desk, desk),
      compModule(size, desk, desk),
      stereoModule(size),
      limiterModule(size, desk),
      outputModule(),
      h('div', 'mc-cheek'),
    );
  }
  root.append(deskEl);
  app.append(root);
}

function osTitle(): HTMLElement {
  return h(
    'div',
    'mc-ostitle',
    '<span class="mc-osicon"></span><span>FastDAW – Mastering · Sommerregen</span><span class="mc-osbtns"><i>–</i><i>▢</i><i>✕</i></span>',
  );
}

function spectrum(): HTMLElement {
  const c = h('canvas', 'mc-spectrum lcd');
  requestAnimationFrame(() => {
    const w = c.clientWidth, hh = c.clientHeight, dpr = devicePixelRatio;
    c.width = w * dpr;
    c.height = hh * dpr;
    const g = c.getContext('2d')!;
    g.scale(dpr, dpr);
    g.strokeStyle = 'rgba(99,240,255,0.1)';
    g.fillStyle = 'rgba(99,240,255,0.45)';
    g.font = '9px Arial';
    const freqs: [number, string][] = [[50, '50'], [100, '100'], [500, '500'], [1000, '1k'], [5000, '5k'], [10000, '10k']];
    const fx = (f: number) => (Math.log10(f / 20) / Math.log10(20000 / 20)) * w;
    for (const [f, l] of freqs) {
      g.beginPath();
      g.moveTo(fx(f), 0);
      g.lineTo(fx(f), hh);
      g.stroke();
      g.fillText(l, fx(f) + 2, hh - 3);
    }
    let s = 7;
    const rnd = () => ((s = (s * 9301 + 49297) % 233280) / 233280);
    const pts: [number, number][] = [];
    for (let x = 0; x <= w; x += 2) {
      const f = x / w;
      let db = -18 - f * 26 + 10 * Math.exp(-Math.pow((f - 0.12) / 0.07, 2)) + 3 * Math.sin(f * 40) * (1 - f) + rnd() * 3;
      if (f < 0.04) db -= (0.04 - f) * 500;
      pts.push([x, hh * 0.08 + (-db / 60) * hh]);
    }
    const grad = g.createLinearGradient(0, 0, 0, hh);
    grad.addColorStop(0, 'rgba(99,240,255,0.55)');
    grad.addColorStop(1, 'rgba(99,240,255,0.04)');
    g.fillStyle = grad;
    g.beginPath();
    g.moveTo(0, hh);
    for (const [x, y] of pts) g.lineTo(x, y);
    g.lineTo(w, hh);
    g.fill();
    g.strokeStyle = '#63f0ff';
    g.shadowColor = '#63f0ff';
    g.shadowBlur = 4;
    g.beginPath();
    pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
    g.stroke();
    g.shadowBlur = 0;
    g.fillStyle = 'rgba(99,240,255,0.8)';
    g.font = 'bold 9px Arial';
    g.fillText('SPECTRUM', 6, 12);
  });
  return c;
}

function history(): HTMLElement {
  const c = h('canvas', 'mc-history lcd');
  requestAnimationFrame(() => {
    const w = c.clientWidth, hh = c.clientHeight, dpr = devicePixelRatio;
    c.width = w * dpr;
    c.height = hh * dpr;
    const g = c.getContext('2d')!;
    g.scale(dpr, dpr);
    const y = (l: number) => ((l + 6) / -24) * -hh * -1 + 0; // -6 oben, -30 unten
    const yy = (l: number) => ((-6 - l) / 24) * hh;
    void y;
    g.strokeStyle = 'rgba(255,176,46,0.6)';
    g.setLineDash([4, 3]);
    g.beginPath();
    g.moveTo(0, yy(-14));
    g.lineTo(w, yy(-14));
    g.stroke();
    g.setLineDash([]);
    let s = 3;
    const rnd = () => ((s = (s * 9301 + 49297) % 233280) / 233280);
    g.strokeStyle = '#6dffb2';
    g.shadowColor = '#6dffb2';
    g.shadowBlur = 4;
    g.lineWidth = 1.4;
    g.beginPath();
    let v = -20;
    for (let x = 0; x <= w; x += 3) {
      const f = x / w;
      const target = f < 0.15 ? -19 : f < 0.4 ? -15 : f < 0.55 ? -12.5 : f < 0.62 ? -17 : -12.8;
      v += (target - v) * 0.15 + (rnd() - 0.5) * 0.8;
      if (x === 0) g.moveTo(x, yy(v));
      else g.lineTo(x, yy(v));
    }
    g.stroke();
    g.shadowBlur = 0;
    g.font = 'bold 9px Arial';
    g.fillStyle = '#6dffb2';
    g.fillText('SHORT-TERM LUFS', 6, 12);
    g.fillStyle = '#ffb02e';
    g.fillText('ZIEL -14', w - 50, yy(-14) - 4);
  });
  return c;
}

// ---------------------------------------------------------------- Variante B: Mastering-Rack

function unit(model: string, name: string, cls: string, ...kids: HTMLElement[]): HTMLElement {
  const u = h('div', `rk-unit ${cls}`);
  const ear = () => h('div', 'rk-ear', '<i></i><i></i>');
  const face = h('div', 'rk-face');
  face.append(h('div', 'rk-plate', `<b>${model}</b><span>${name}</span><i class="led led-green on"></i>`));
  const body = h('div', 'rk-body');
  body.append(...kids);
  face.append(body);
  u.append(ear(), face, ear());
  return u;
}

function rackMeter(): HTMLElement {
  const vuBox = h('div', 'mc-vubox');
  vuBox.append(vu('L', -1), vu('R', -2.2));
  const side = h('div', 'rk-meter-side');
  side.append(lufs(), corr());
  return unit('LM-2', 'LOUDNESS METER', 'rk-meter rk-2u', vuBox, side);
}

function rackEq(): HTMLElement {
  const bands = h('div', 'mc-bands');
  const hpf = h('div', 'mc-band mc-band-hpf');
  hpf.append(h('div', 'mc-band-name', 'HPF'));
  hpf.append(knob({ label: 'FREQ', n: 0.15, color: '#c9c9c2', size: 'xs', value: '25 Hz' }));
  hpf.append(btn('IN', 'in', true));
  bands.append(hpf);
  for (const b of BANDS) bands.append(eqBand(b, 'sm', false));
  return unit('ME-5', 'M/S MASTERING EQ', 'rk-eq rk-2u', bands);
}

function rackComp(): HTMLElement {
  const left = h('div', 'rk-comp-left');
  left.append(grNeedle('GR', 2.5));
  const btns = h('div', 'rk-btns');
  btns.append(btn('IN', 'in', true), btn('SC HPF', 'sc', true));
  left.append(btns);
  return unit('BC-1', 'BUS COMPRESSOR', 'rk-comp rk-2u', left, compKnobs('sm'));
}

function rackStereo(): HTMLElement {
  const k = h('div', 'mc-knobs');
  k.append(
    knob({ label: 'WIDTH', n: 0.575, color: '#c9c9c2', size: 'xs', value: '115 %' }),
    knob({ label: 'BASS MONO', n: 0.6, color: '#c9c9c2', size: 'xs', value: '120 Hz' }),
  );
  const b = h('div', 'rk-btns');
  b.append(btn('IN', 'in', true), btn('MONO', 'mono'));
  return unit('SW-1', 'STEREO', 'rk-stereo rk-1u', k, b);
}

function rackLimit(): HTMLElement {
  const k = h('div', 'mc-knobs');
  k.append(
    knob({ label: 'GAIN', n: 0.375, color: '#c8201b', size: 'xs', value: '+4.5 dB' }),
    knob({ label: 'CEILING', n: 0.83, color: '#c9c9c2', size: 'xs', value: '-1.0 dBTP' }),
  );
  const b = h('div', 'rk-btns');
  b.append(btn('IN', 'in', true));
  return unit('PL-1', 'PEAK LIMITER', 'rk-limit rk-1u', k, limitLeds(), b);
}

function rackB(): void {
  const port = form === 'port';
  const root = h('div', 'mc-root mc-b');
  if (form === 'desk') root.append(osTitle());
  root.append(header(port));
  const rack = h('div', 'rk-rack');
  if (port) {
    const col = h('div', 'rk-col');
    col.append(rackMeter(), rackEq(), rackComp(), rackStereo(), rackLimit());
    rack.append(col);
  } else {
    const c1 = h('div', 'rk-col');
    c1.append(rackMeter(), rackEq());
    const c2 = h('div', 'rk-col');
    c2.append(rackComp(), rackStereo(), rackLimit());
    rack.append(c1, c2);
  }
  root.append(rack);
  app.append(root);
}

(variant === 'b' ? rackB : consoleA)();

setTimeout(() => {
  for (const [m, l] of vus) (m as unknown as { draw(a: number, b: number | null): void }).draw(vuAngle(l), null);
  for (const [g, gr] of grs) g.update(gr, 10);
  document.body.dataset.ready = '1';
}, 300);
