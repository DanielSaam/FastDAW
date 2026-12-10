// Hochformat-Entwürfe (nur Mockups, kein App-Code): baut die Bildschirme mit den echten
// Bedienelementen (Fader, VU, Drehregler) und dem echten Stylesheet nach.
// Aufruf: /mockups/portrait.html?s=edit | mix-big | mix-four | mix-sheet | mix-bridge | rec
import '../src/styles.css';
import './portrait.css';
import { Fader, Knob, VuMeter, RotaryKnob, LedMeter, formatPan } from '../src/ui/controls';

interface T {
  n: string;
  c: string;
  db: number;
  vu: number;
  pan: number;
  st?: boolean;
  rec?: boolean;
  solo?: boolean;
  mute?: boolean;
  a?: number;
  b?: number;
  eq?: number[];
  fx?: string[];
  /** Clips: [Start in Takten, Länge in Takten] */
  clips: [number, number][];
}

const TRACKS: T[] = [
  { n: 'Kick', c: '#d9534f', db: -1.5, vu: -2, pan: 0, eq: [4, -3, 0, 2], clips: [[1, 9]] },
  { n: 'Snare', c: '#e8833a', db: -3, vu: -4, pan: 0.1, a: 0.35, eq: [0, 2, 3, 1], clips: [[1, 9]] },
  { n: 'Overheads', c: '#e3c440', db: -6, vu: -7, pan: 0, st: true, eq: [-2, 0, 0, 4], clips: [[1, 9]] },
  { n: 'Bass', c: '#5cb85c', db: -2, vu: -1, pan: 0, fx: ['TUBE'], eq: [3, -2, 1, 0], clips: [[1, 4], [5, 5]] },
  { n: 'Gitarre L', c: '#3fb7c9', db: -5, vu: -6, pan: -0.7, a: 0.25, clips: [[3, 7]] },
  { n: 'Gitarre R', c: '#3fb7c9', db: -5, vu: -8, pan: 0.7, a: 0.25, clips: [[3, 7]] },
  { n: 'Keys', c: '#4f7fe0', db: -8, vu: -11, pan: 0, st: true, b: 0.3, clips: [[5, 5]] },
  { n: 'Vocals', c: '#b05ce0', db: -0.5, vu: 0.5, pan: 0, rec: true, a: 0.45, b: 0.3, fx: ['TUBE', 'DE-ESS'], eq: [-1, -2, 3, 4], clips: [[2, 3.5], [6, 4]] },
  { n: 'Backing', c: '#e05ca8', db: -9, vu: -13, pan: -0.3, a: 0.5, clips: [[6, 4]] },
  { n: 'Room', c: '#9a8f7a', db: -12, vu: -20, pan: 0, mute: true, st: true, clips: [[1, 9]] },
];

const app = document.getElementById('app')!;
const screen = new URLSearchParams(location.search).get('s') ?? 'edit';
document.body.dataset.screen = screen;

const VU_MIN = -20;
const VU_MAX = 3;
function vuAngle(vu: number): number {
  const frac = Math.pow(10, Math.max(VU_MIN - 5, vu) / 20) / Math.pow(10, VU_MAX / 20);
  const minFrac = Math.pow(10, VU_MIN / 20) / Math.pow(10, VU_MAX / 20);
  const f = (frac - minFrac) / (1 - minFrac);
  return (-50 + f * 100) * (Math.PI / 180);
}

/** VUs zeichnen erst, wenn die Größe bekannt ist */
const vus: [VuMeter, number, number | null][] = [];
function vu(t: { vu: number; st?: boolean } | null, label = 'VU', peak = false): HTMLElement {
  const m = new VuMeter(label);
  if (t?.st) m.setStereo(true);
  vus.push([m, t ? t.vu : -30, t?.st ? t.vu - 1.5 : null]);
  if (peak) m.el.querySelector('.peak-led')!.classList.add('on');
  return m.el;
}

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', html = ''): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html) e.innerHTML = html;
  return e;
}

const SVG = {
  start: '<svg viewBox="0 0 24 24"><rect x="4" y="5" width="2.5" height="14"></rect><path d="M20 5v14L8 12z"></path></svg>',
  stop: '<svg viewBox="0 0 24 24"><rect x="5" y="5" width="14" height="14"></rect></svg>',
  play: '<svg viewBox="0 0 24 24"><path d="M6 4v16l14-8z"></path></svg>',
  rec: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="7"></circle></svg>',
  undo: '<svg viewBox="0 0 24 24"><path d="M9 4L3 10l6 6v-4h5a4 4 0 010 8h-3v3h3a7 7 0 000-14H9z"></path></svg>',
  redo: '<svg viewBox="0 0 24 24"><path d="M15 4l6 6-6 6v-4h-5a4 4 0 000 8h3v3h-3a7 7 0 010-14h5z"></path></svg>',
  menu: '<svg viewBox="0 0 24 24"><path d="M4 6h16v2H4zM4 11h16v2H4zM4 16h16v2H4z"></path></svg>',
  grab: '<svg viewBox="0 0 24 24"><path d="M8 11V5.5a1.5 1.5 0 013 0V10h.5V4a1.5 1.5 0 013 0v6h.5V5.5a1.5 1.5 0 013 0V15c0 3.5-2.5 6-6 6h-1c-2.5 0-3.8-1-5-3l-3-5a1.4 1.4 0 012.3-1.6L8 13z"></path></svg>',
  sel: '<svg viewBox="0 0 24 24"><path d="M9 3h6M9 21h6M12 3v18" stroke="currentColor" stroke-width="2" fill="none"></path></svg>',
  split: '<svg viewBox="0 0 24 24"><path d="M3 7h7v10H3zM14 7h7v10h-7z"></path><path d="M12 2v20" stroke="currentColor" stroke-width="1.5"></path></svg>',
  del: '<svg viewBox="0 0 24 24"><path d="M6 7h12l-1 13H7zM9 4h6l1 2H8z"></path></svg>',
};

/** Obere Leiste im Hochformat: zwei Zeilen statt einer */
function topbar(view: 'edit' | 'mix' | 'rec', playing: boolean, recording = false): HTMLElement {
  const bar = h('header', 'topbar pm-topbar');
  const tab = (v: string, label: string) => `<button class="seg-btn ${view === v ? 'on' : ''}">${label}</button>`;
  bar.innerHTML = `
    <div class="topbar-row">
      <div class="seg">${tab('edit', 'EDIT')}${tab('mix', 'MIX')}${tab('rec', 'REC')}</div>
      <div class="counter lcd pm-counter"><div class="counter-main">${recording ? '  6|2|340' : playing ? '  5|3|115' : '  1|1|000'}</div><div class="counter-sub">${recording ? '0:10.680' : playing ? '0:08.810' : '0:00.000'}</div></div>
      <button class="seg-btn icon menu-btn">${SVG.menu}</button>
    </div>
    <div class="topbar-row">
      <div class="transport">
        <button class="tp">${SVG.start}</button>
        <button class="tp">${SVG.stop}</button>
        <button class="tp tp-play ${playing ? 'on' : ''}">${SVG.play}</button>
        <button class="tp tp-rec ${recording ? 'on' : ''}">${SVG.rec}</button>
      </div>
      <div class="seg"><button class="seg-btn lcd-btn"><small>BPM</small> 120</button><button class="seg-btn ${view === 'rec' ? 'on' : ''}">CLICK</button></div>
    </div>`;
  return bar;
}

// ---------------------------------------------------------------- Edit

function waveCanvas(seed: number, color: string): HTMLCanvasElement {
  const c = h('canvas', 'pm-wave');
  requestAnimationFrame(() => {
    const w = c.clientWidth, hh = c.clientHeight, dpr = devicePixelRatio;
    c.width = w * dpr;
    c.height = hh * dpr;
    const g = c.getContext('2d')!;
    g.scale(dpr, dpr);
    g.fillStyle = color;
    let s = seed * 9301 + 49297;
    const rnd = () => ((s = (s * 9301 + 49297) % 233280) / 233280);
    for (let x = 0; x < w; x++) {
      const beat = Math.pow(Math.max(0, Math.sin((x + seed * 13) / 11)), 6);
      const a = (0.25 + 0.55 * beat + 0.2 * rnd()) * (hh / 2 - 1);
      g.fillRect(x, hh / 2 - a, 1, a * 2);
    }
  });
  return c;
}

const BAR = 74; // px pro Takt im Entwurf
const HEAD = 104;

function editScreen(): void {
  app.append(topbar('edit', true));
  // Werkzeugleiste (nur Edit): Undo/Redo + Werkzeuge
  const tools = h('div', 'pm-tools');
  tools.innerHTML = `
    <div class="seg"><button class="seg-btn icon">${SVG.undo}</button><button class="seg-btn icon" disabled>${SVG.redo}</button></div>
    <div class="seg"><button class="seg-btn icon on">${SVG.grab}</button><button class="seg-btn icon">${SVG.sel}</button><button class="seg-btn on">GRID</button><button class="seg-btn icon">${SVG.split}</button><button class="seg-btn icon">${SVG.del}</button></div>`;
  app.append(tools);

  const win = h('div', 'pm-edit');
  const ruler = h('div', 'pm-ruler');
  ruler.innerHTML = `
    <div class="pm-corner">
      <div class="pm-corner-row"><span>MARKER</span><button class="rc-btn">+</button></div>
      <div class="pm-corner-row"><button class="rc-btn rc-loop on">LOOP</button><button class="rc-btn">1/8</button></div>
    </div>
    <div class="pm-ruler-lane">
      <div class="pm-markers">
        <span class="pm-sec" style="left:0;width:${BAR * 1.5}px;background:#5b7fb8">INTRO</span>
        <span class="pm-sec" style="left:${BAR * 1.5}px;width:${BAR * 2}px;background:#c9524a">STROPHE</span>
        <span class="pm-sec" style="left:${BAR * 3.5}px;width:${BAR * 2}px;background:#3f9a54">REFRAIN</span>
      </div>
      <div class="pm-bars">${Array.from({ length: 6 }, (_, i) => `<span style="left:${i * BAR}px">${i + 1}</span>`).join('')}</div>
      <div class="pm-loopbar" style="left:${BAR * 1.5}px;width:${BAR * 2}px"></div>
    </div>`;
  win.append(ruler);

  const rows = h('div', 'pm-rows');
  TRACKS.forEach((t, i) => {
    const sel = t.n === 'Vocals';
    const row = h('div', 'pm-row' + (sel ? ' selected' : ''));
    row.style.setProperty('--c', t.c);
    const head = h('div', 'pm-head');
    const flags = [t.rec ? '<i class="f-rec">R</i>' : '', t.solo ? '<i class="f-solo">S</i>' : '', t.mute ? '<i class="f-mute">M</i>' : '', t.st ? '<i class="f-st">ST</i>' : ''].join('');
    head.innerHTML = `
      <div class="th-color"></div>
      <div class="pm-head-main">
        <button class="th-name"><b>${i + 1}</b>${t.n}</button>
        ${sel
          ? `<div class="pm-head-btns"><button class="mini rec ${t.rec ? 'on' : ''}">R</button><button class="mini solo">S</button><button class="mini mute">M</button></div>
             <div class="pm-head-btns"><button class="mini fx">FX</button><button class="th-auto auto-read">READ</button></div>`
          : `<div class="pm-flags">${flags}</div>`}
      </div>`;
    const lm = new LedMeter();
    lm.setStereo(!!t.st);
    const lvl = t.mute ? -100 : t.vu - 12;
    lm.el.querySelectorAll('.led-col').forEach((col, ci) => {
      const steps = [-42, -36, -30, -24, -18, -12, -9, -6, -3, -1];
      const leds = [...col.querySelectorAll('i')].reverse();
      steps.forEach((s, k) => leds[k].classList.toggle('on', lvl - ci * 2 >= s));
    });
    const meter = h('div', 'th-meter');
    meter.append(lm.el);
    head.append(meter);
    const lane = h('div', 'pm-lane');
    t.clips.forEach(([start, len], k) => {
      const clip = h('div', 'clip' + (sel && k === 1 ? ' selected' : ''));
      clip.style.left = `${(start - 1) * BAR}px`;
      clip.style.width = `${len * BAR}px`;
      clip.innerHTML = `<div class="clip-name">${t.n}_0${k + 1}</div>`;
      clip.append(waveCanvas(i * 7 + k, 'rgba(20,20,20,0.75)'));
      lane.append(clip);
    });
    row.append(head, lane);
    rows.append(row);
  });
  const add = h('div', 'pm-addtrack', '<button class="rc-btn">+ SPUR</button><span>10 Spuren · Wischen = scrollen, zwei Finger = zoomen</span>');
  rows.append(add);
  win.append(rows);
  win.append(h('div', 'pm-loopshade'), h('div', 'pm-playhead'));
  app.append(win);

  note('EDIT · Spuren untereinander, Kopf 104 px statt 172 px. R/S/M/FX/Auto nur an der gewählten Spur, an den anderen nur Status-Lämpchen.');
}

// ---------------------------------------------------------------- Mix: Kanalzug wie im Querformat

function eqCanvas(gains: number[] = [0, 0, 0, 0], color = '#63f0ff'): HTMLCanvasElement {
  const c = h('canvas');
  requestAnimationFrame(() => {
    const w = c.clientWidth, hh = c.clientHeight, dpr = devicePixelRatio;
    c.width = w * dpr;
    c.height = hh * dpr;
    const g = c.getContext('2d')!;
    g.scale(dpr, dpr);
    g.strokeStyle = 'rgba(99,240,255,0.15)';
    g.beginPath();
    g.moveTo(0, hh / 2);
    g.lineTo(w, hh / 2);
    g.stroke();
    const centers = [0.12, 0.38, 0.62, 0.88];
    g.strokeStyle = color;
    g.shadowColor = color;
    g.shadowBlur = 4;
    g.lineWidth = 1.5;
    g.beginPath();
    for (let x = 0; x <= w; x++) {
      const f = x / w;
      let db = 0;
      gains.forEach((gn, i) => (db += gn * Math.exp(-Math.pow((f - centers[i]) / 0.11, 2))));
      const y = hh / 2 - (db / 15) * (hh / 2 - 2);
      if (x === 0) g.moveTo(x, y);
      else g.lineTo(x, y);
    }
    g.stroke();
  });
  return c;
}

function strip(t: T, idx: number): HTMLElement {
  const s = h('div', 'strip');
  s.style.setProperty('--c', t.c);
  s.innerHTML = '<span class="screw" style="--r:76deg"></span><span class="screw" style="--r:1deg"></span><div class="strip-color"></div>';
  s.append(vu(t, t.st ? 'VU' : 'VU', t.vu > 0));
  const eq = h('button', 'eq-module', '<span class="eq-module-label"><i class="led led-green on"></i>EQ</span>');
  eq.append(eqCanvas(t.eq ?? [0, 0, 0, 0]));
  s.append(eq);
  const fx = t.fx?.length ?? 0;
  s.append(h('div', 'proc-row', `
    <button class="dyn-module"><span class="dyn-module-label"><i class="led led-green ${t.n === 'Vocals' || t.n === 'Bass' ? 'on' : ''}"></i>DYN</span>
      <div class="gr-meter gr-strip">${'<i class="yellow"></i>'.repeat(6)}${'<i class="red"></i>'.repeat(3)}</div></button>
    <button class="fx-module"><i class="led led-amber ${fx ? 'on' : ''}"></i><span>FX</span><b>${fx || ''}</b></button>`));
  const knobs = h('div', 'knob-row');
  for (const [i, v, col] of [[0, t.a ?? 0, '#4f9fe0'], [1, t.b ?? 0, '#e0a43c']] as [number, number, string][]) {
    const send = h('div', 'send' + (v > 0 ? ' open' : ''));
    const r = new RotaryKnob({ label: '', color: col, size: 'sm', def: 0 });
    r.set(v);
    send.append(r.el, h('button', 'send-pre', `<b>${'AB'[i]}</b><span>PRE</span>`));
    knobs.append(send);
  }
  const pan = new Knob(t.st ? 'BAL' : 'PAN');
  pan.set(t.pan);
  knobs.append(pan.el);
  s.append(knobs);
  s.append(h('div', 'lcd lcd-small', formatPan(t.pan).replace('<', '&lt;')));
  s.append(h('div', 'strip-buttons', `
    <button class="hw-btn btn-rec ${t.rec ? 'on' : ''}"><span>REC</span></button>
    <button class="hw-btn btn-solo ${t.solo ? 'on' : ''}"><span>SOLO</span></button>
    <button class="hw-btn btn-mute ${t.mute ? 'on' : ''}"><span>MUTE</span></button>`));
  s.append(h('div', 'lcd-row', `<button class="auto-btn auto-read">READ</button><div class="lcd lcd-small">${t.db.toFixed(1)}</div>`));
  const fs = h('div', 'fader-section');
  const f = new Fader();
  f.setDb(t.db);
  fs.append(f.el);
  s.append(fs);
  s.append(h('div', 'scribble', `<button class="scribble-name">${t.n}</button>`));
  s.append(h('div', 'channel-num', String(idx + 1)));
  return s;
}

/** Bank-Leiste unten: welche Kanäle gerade zu sehen sind, wie die BANK-Tasten einer Controller-Konsole */
function bankBar(from: number, count: number, sel = -1): HTMLElement {
  const bar = h('div', 'pm-bank');
  bar.append(h('button', 'pm-bank-btn', '◀<small>BANK</small>'));
  const rail = h('div', 'pm-rail');
  TRACKS.forEach((t, i) => {
    const on = i >= from && i < from + count;
    const b = h('button', 'pm-rail-ch' + (on ? ' on' : '') + (i === sel ? ' sel' : ''));
    b.style.setProperty('--c', t.c);
    const lvl = t.mute ? 0 : Math.max(0, Math.min(1, (t.vu + 22) / 25));
    b.innerHTML = `<i class="pm-rail-led" style="--l:${lvl}"></i><span>${i + 1}</span>`;
    rail.append(b);
  });
  const m = h('button', 'pm-rail-ch pm-rail-master', '<i class="pm-rail-led" style="--l:.8"></i><span>M</span>');
  rail.append(m);
  bar.append(rail, h('button', 'pm-bank-btn', '▶<small>BANK</small>'));
  return bar;
}

function brand(text: string, right = ''): HTMLElement {
  return h('div', 'console-brand', `FASTDAW<small>${text}</small>${right ? `<small>${right}</small>` : ''}`);
}

function mixFour(sheet: boolean): void {
  app.append(topbar('mix', true));
  const win = h('div', 'mix-window pm-mix' + (sheet ? ' pm-compact' : ''));
  win.append(brand('KANAL 5 – 8 VON 10'));
  const bed = h('div', 'console-bed pm-bed4');
  const strips = h('div', 'console-strips');
  for (let i = 4; i < 8; i++) strips.append(strip(TRACKS[i], i));
  bed.append(strips);
  win.append(bed);
  if (!sheet) win.append(bankBar(4, 4));
  app.append(win);
  if (sheet) {
    app.append(eqSheet(TRACKS[7]));
    note('MIX · 4 Kanalzüge, EQ als Blatt von unten: Fader bleiben oben sichtbar und bedienbar.');
  } else {
    note('MIX · 4 Kanalzüge mit langen Fadern (fast doppelt so lang wie quer). Wischen oder BANK = nächste 4.');
  }
}

function eqSheet(t: T): HTMLElement {
  const sh = h('div', 'pm-sheet');
  sh.style.setProperty('--c', t.c);
  sh.innerHTML = `
    <div class="pm-grab"></div>
    <div class="pm-sheet-head">
      <div class="pm-sheet-name"><i style="background:${t.c}"></i>8 · ${t.n.toUpperCase()}</div>
      <div class="seg pm-sheet-tabs"><button class="seg-btn on">EQ</button><button class="seg-btn">DYN</button><button class="seg-btn">FX</button><button class="seg-btn">SEND</button></div>
    </div>
    <div class="pm-eq-face">
      <div class="pm-eq-title"><span class="led led-green on"></span>BRIT CHANNEL EQ<span class="pm-eq-model">BRIT | NASH 32</span></div>
      <div class="pm-eq-screen"></div>
      <div class="pm-eq-bands"></div>
    </div>`;
  sh.querySelector('.pm-eq-screen')!.append(eqCanvas([-1, -2, 3, 4]));
  const bands = sh.querySelector('.pm-eq-bands')!;
  const defs: [string, string, number, number][] = [
    ['LF', '#2b2b2b', 0.45, 0.25],
    ['LMF', '#3d6fc4', 0.42, 0.35],
    ['HMF', '#3d9a4a', 0.62, 0.6],
    ['HF', '#c43d3d', 0.68, 0.7],
  ];
  for (const [name, col, gain, freq] of defs) {
    const b = h('div', 'pm-eq-band', `<div class="pm-eq-band-label" style="--bc:${col}">${name}</div>`);
    const kg = new RotaryKnob({ label: 'GAIN', color: col, def: 0.5, detent: true, ends: ['-', '+'] });
    kg.set(gain);
    const kf = new RotaryKnob({ label: 'FREQ', color: col, size: 'sm', def: 0.5 });
    kf.set(freq);
    b.append(kg.el, kf.el);
    bands.append(b);
  }
  const extra = h('div', 'pm-eq-extra', '<button class="hw-btn btn-eqin on"><span>EQ IN</span></button><button class="hw-btn btn-bell"><span>BELL</span></button><button class="hw-btn btn-bell"><span>PRE DYN</span></button>');
  const hpf = new RotaryKnob({ label: 'HPF', color: '#d8d8d4', size: 'sm', def: 0 });
  hpf.set(0.3);
  extra.prepend(hpf.el);
  sh.querySelector('.pm-eq-face')!.append(extra);
  return sh;
}

// ---------------------------------------------------------------- Mix: ein Kanalzug ganz groß

function bigLeds(level: number, cls = ''): HTMLElement {
  const m = h('div', 'pm-bigled ' + cls);
  for (let c = 0; c < 2; c++) {
    const col = h('div', 'pm-bigled-col');
    for (let i = 0; i < 30; i++) {
      const db = -60 + i * 2.1;
      const led = h('i', db > -3 ? 'red' : db > -12 ? 'yellow' : 'green');
      if (db <= level - c * 1.5) led.classList.add('on');
      col.prepend(led);
    }
    m.append(col);
  }
  return m;
}

function mixBig(): void {
  const t = TRACKS[7];
  app.append(topbar('mix', true));
  const win = h('div', 'mix-window pm-mix');
  win.append(brand('KANAL-DETAIL', '◀ wischen ▶'));
  const big = h('div', 'pm-big');
  big.style.setProperty('--c', t.c);

  const head = h('div', 'pm-big-head');
  head.innerHTML = `<button class="pm-nav">◀</button><div class="scribble"><button class="scribble-name">8 · ${t.n}</button></div><button class="pm-nav">▶</button>`;
  big.append(head);

  const vuBox = h('div', 'pm-big-vu');
  vuBox.append(vu({ vu: t.vu }, 'VU', true));
  big.append(vuBox);

  // Bearbeitungs-Module nebeneinander, Antippen öffnet das Blatt von unten
  const procs = h('div', 'pm-big-procs');
  const eq = h('button', 'eq-module', '<span class="eq-module-label"><i class="led led-green on"></i>BRIT EQ</span>');
  eq.append(eqCanvas(t.eq));
  const dyn = h('button', 'pm-big-dyn', `<span class="dyn-module-label"><i class="led led-green on"></i>DYN 4:1</span><div class="gr-meter gr-strip">${'<i class="yellow on"></i>'.repeat(3)}${'<i class="yellow"></i>'.repeat(3)}${'<i class="red"></i>'.repeat(3)}</div><span class="pm-gr">GR -4 dB</span>`);
  const fx = h('button', 'pm-big-fx', `<span class="pm-fx-title"><i class="led led-amber on"></i>FX-RACK</span>${t.fx!.map((f) => `<span class="pm-fx-chip">${f}</span>`).join('')}<span class="pm-fx-chip pm-fx-empty">+</span>`);
  procs.append(eq, dyn, fx);
  big.append(procs);

  const lower = h('div', 'pm-big-lower');
  // links: Drehregler und Tasten
  const ctl = h('div', 'pm-big-ctl');
  const knobs = h('div', 'pm-big-knobs');
  for (const [lbl, v, col] of [['SEND A', t.a!, '#4f9fe0'], ['SEND B', t.b!, '#e0a43c']] as [string, number, string][]) {
    const r = new RotaryKnob({ label: lbl, color: col, def: 0 });
    r.set(v);
    const w = h('div', 'pm-knobwrap');
    w.append(r.el, h('button', 'send-pre', `<b>${lbl.slice(-1)}</b><span>PRE</span>`));
    knobs.append(w);
  }
  const pan = new Knob('PAN');
  pan.set(t.pan);
  const pw = h('div', 'pm-knobwrap pm-panwrap');
  pw.append(pan.el, h('div', 'lcd lcd-small', '&lt;C&gt;'));
  knobs.append(pw);
  ctl.append(knobs);
  ctl.append(h('div', 'strip-buttons pm-big-btns', `
    <button class="hw-btn btn-rec on"><span>REC</span></button>
    <button class="hw-btn btn-solo"><span>SOLO</span></button>
    <button class="hw-btn btn-mute"><span>MUTE</span></button>
    <button class="auto-btn auto-read has">READ</button>`));
  ctl.append(h('div', 'pm-io', '<div class="io-label"><span>IN</span> MIC 1</div><div class="io-label"><span>OUT</span> MAIN</div>'));
  lower.append(ctl);
  // rechts: langer Fader mit großer LED-Kette
  const fsec = h('div', 'pm-big-fader');
  fsec.append(h('div', 'lcd pm-big-db', '-0.5 <small>dB</small>'));
  const fr = h('div', 'pm-big-fader-row');
  const f = new Fader();
  f.setDb(t.db);
  fr.append(f.el, bigLeds(-4));
  fsec.append(fr);
  lower.append(fsec);
  big.append(lower);
  win.append(big, bankBar(7, 1, 7));
  app.append(win);
  note('MIX · ein Kanalzug bildschirmfüllend: großes VU, langer Fader (ca. 380 px) mit LED-Kette, alles in Daumengröße.');
}

// ---------------------------------------------------------------- Mix: Meterbridge + schmale Fader

function mixBridge(): void {
  app.append(topbar('mix', true));
  const win = h('div', 'mix-window pm-mix');
  win.append(brand('METERBRIDGE'));
  const bridge = h('div', 'pm-bridge');
  TRACKS.slice(0, 8).forEach((t, i) => {
    const cell = h('div', 'pm-bridge-cell');
    cell.append(vu(t, t.st ? 'VU' : 'VU', t.vu > 0));
    cell.append(h('div', 'pm-bridge-label', `<i style="background:${t.c}"></i>${i + 1} ${t.n}`));
    bridge.append(cell);
  });
  const mcell = h('div', 'pm-bridge-cell pm-bridge-master');
  const pair = h('div', 'vu-pair');
  pair.append(vu({ vu: -1 }, 'L'), vu({ vu: -1.6 }, 'R'));
  mcell.append(pair, h('div', 'pm-bridge-label', 'MASTER'));
  bridge.append(mcell);
  win.append(bridge);

  const faders = h('div', 'pm-narrow');
  TRACKS.slice(0, 8).forEach((t, i) => {
    const s = h('div', 'strip pm-nstrip');
    s.style.setProperty('--c', t.c);
    s.innerHTML = `<div class="strip-color"></div>
      <div class="pm-nbtns"><button class="hw-btn btn-solo ${t.solo ? 'on' : ''}"><span>S</span></button><button class="hw-btn btn-mute ${t.mute ? 'on' : ''}"><span>M</span></button></div>
      <div class="lcd lcd-small">${t.db.toFixed(1)}</div>`;
    const fs = h('div', 'fader-section');
    const f = new Fader();
    f.setDb(t.db);
    fs.append(f.el);
    s.append(fs, h('div', 'scribble', `<button class="scribble-name">${abbrev(t.n)}</button>`));
    void i;
    faders.append(s);
  });
  const ms = h('div', 'strip strip-master pm-nstrip pm-nmaster');
  ms.innerHTML = '<div class="lcd lcd-small">0.0</div>';
  const mfs = h('div', 'fader-section');
  const mf = new Fader({ master: true });
  mf.setDb(0);
  mfs.append(mf.el);
  ms.append(mfs, h('div', 'master-plate', 'MST'));
  faders.append(ms);
  win.append(faders);
  app.append(win);
  note('MIX · Meterbridge: 8 große VUs + Master oben, darunter alle Fader schmal. Antippen eines VUs = Kanal-Detail.');
}

function abbrev(n: string): string {
  const map: Record<string, string> = { Overheads: 'OH', 'Gitarre L': 'GT L', 'Gitarre R': 'GT R', Backing: 'BKG', Vocals: 'VOX' };
  return map[n] ?? n.slice(0, 4);
}

// ---------------------------------------------------------------- Aufnahme-Modus

function recScreen(): void {
  const t = TRACKS[7];
  app.append(topbar('rec', true, true));
  const win = h('div', 'mix-window pm-rec');
  win.append(brand('AUFNAHME'));
  const body = h('div', 'pm-rec-body');
  const sel = h('div', 'pm-rec-track');
  sel.innerHTML = `<span class="pm-rec-lbl">SPUR</span><div class="scribble"><button class="scribble-name">8 · ${t.n} ▾</button></div><div class="io-label"><span>IN</span> MIC 1</div>`;
  body.append(sel);
  const vuBox = h('div', 'pm-rec-vu');
  vuBox.append(vu({ vu: 1.2 }, 'VU', true));
  vuBox.append(h('div', 'pm-clip-led', '<span class="led on"></span>CLIP'));
  body.append(vuBox);
  body.append(bigLeds(-2, 'pm-rec-leds'));
  body.append(h('div', 'lcd pm-rec-time', '<small>TAKE 4 · LÄUFT</small>0:10.68'));
  body.append(h('div', 'pm-rec-opts', `
    <button class="rc-btn rc-loop on">LOOP</button><button class="rc-btn">PUNCH</button><button class="rc-btn on-amber">1-2-3-4</button><button class="rc-btn on-amber">CLICK</button>`));
  const takes = h('div', 'pm-takes');
  takes.innerHTML = `<div class="pm-takes-head">TAKES · STROPHE 1</div>
    ${[['T1', '0:16.0', ''], ['T2', '0:16.0', '★'], ['T3', '0:16.0', ''], ['T4', '0:10.7', 'rec']].map(([n, d, f]) => `
      <div class="pm-take ${f === 'rec' ? 'rec' : ''}"><b>${n}</b><span>${f === 'rec' ? 'nimmt auf …' : 'Take ' + n.slice(1)}</span><span class="pm-take-d">${d}</span>
      <button class="mini">${f === 'rec' ? '●' : '▶'}</button><button class="mini ${f === '★' ? 'star' : ''}">★</button></div>`).join('')}`;
  body.append(takes);
  body.append(h('div', 'pm-rec-pad', `
    <button class="pm-rec-side">${SVG.stop}<span>STOP</span></button>
    <button class="pm-rec-big on"><i></i></button>
    <button class="pm-rec-side">${SVG.undo}<span>TAKE<br>VERWERFEN</span></button>`));
  win.append(body);
  app.append(win);
  note('REC · Aufnahme mit einer Hand: großes VU, Take-Liste, riesige Aufnahmetaste unten im Daumenbereich.');
}

/** Kleine Beschriftung, nur für die Screenshots (?note=0 blendet sie aus) */
function note(text: string): void {
  if (new URLSearchParams(location.search).get('note') === '0') return;
  app.append(h('div', 'pm-note', text));
}

const screens: Record<string, () => void> = {
  edit: editScreen,
  'mix-big': mixBig,
  'mix-four': () => mixFour(false),
  'mix-sheet': () => mixFour(true),
  'mix-bridge': mixBridge,
  rec: recScreen,
};
(screens[screen] ?? editScreen)();

// VU-Zeiger setzen, sobald die Größen bekannt sind
setTimeout(() => {
  for (const [m, l, r] of vus) {
    const d = m as unknown as { draw(a: number, b: number | null): void };
    d.draw(vuAngle(l), r === null ? null : vuAngle(r));
  }
  document.body.dataset.ready = '1';
}, 250);
