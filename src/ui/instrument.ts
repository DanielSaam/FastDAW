// Instrument-Fenster einer Instrument-Spur: Frontplatte des eingebauten Synths (Oszillatoren,
// Filter, Hüllkurve, Stimme) bzw. des Samplers, Presets und eine kleine Klaviatur zum Anspielen.
// Jede Änderung rechnet die MIDI-Clips der Spur neu (midi/renderer.ts).

import type { App } from '../app';
import { RotaryKnob } from './controls';
import { popupMenu } from './menu';
import { type Instrument, type SynthParams, SYNTH_PRESETS, SYNTH_RANGES, WAVES, WAVE_LABEL, type Wave, synthPreset } from '../midi/instrument';
import { noteName } from '../midi/notes';
import type { NativeEngine } from '../audio/native/engine';
import { type PluginEntry, native } from '../audio/native/bridge';
import { buildKoloss, showKolossPresets, stepKolossPreset } from './koloss';
import { fromSimple } from '../midi/koloss/params';
import { KOLOSS_PRESETS, kolossPreset } from '../midi/koloss/presets';

type NumKey = keyof typeof SYNTH_RANGES;

interface KnobSpec {
  key: NumKey;
  label: string;
  color: string;
  /** Regelweg logarithmisch (Frequenzen, Zeiten) */
  log?: boolean;
  fmt: (v: number) => string;
}

const ms = (v: number) => (v < 1 ? `${Math.round(v * 1000)} ms` : `${v.toFixed(2)} s`);
const pct = (v: number) => `${Math.round(v * 100)} %`;
const hz = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(1)} kHz` : `${Math.round(v)} Hz`);

const SECTIONS: { title: string; knobs: KnobSpec[]; waves?: ('wave1' | 'wave2')[]; mono?: boolean }[] = [
  {
    title: 'OSZILLATOREN',
    waves: ['wave1', 'wave2'],
    knobs: [
      { key: 'semi2', label: 'SEMI 2', color: '#e8a33d', fmt: (v) => `${v > 0 ? '+' : ''}${Math.round(v)} HT` },
      { key: 'detune', label: 'DETUNE', color: '#e8a33d', fmt: (v) => `${Math.round(v)} ct` },
      { key: 'mix', label: 'MIX 2', color: '#e8a33d', fmt: pct },
      { key: 'sub', label: 'SUB', color: '#d8cf3a', fmt: pct },
      { key: 'noise', label: 'NOISE', color: '#bfc3ca', fmt: pct },
    ],
  },
  {
    title: 'FILTER 24 dB',
    knobs: [
      { key: 'cutoff', label: 'CUTOFF', color: '#4a7fd6', log: true, fmt: hz },
      { key: 'reso', label: 'RESO', color: '#4a7fd6', fmt: pct },
      { key: 'envAmt', label: 'ENV', color: '#3fb6c7', fmt: (v) => `${v.toFixed(1)} Okt` },
      { key: 'fdecay', label: 'F.DECAY', color: '#3fb6c7', log: true, fmt: ms },
      { key: 'keytrack', label: 'KEY', color: '#3fb6c7', fmt: pct },
    ],
  },
  {
    title: 'HÜLLKURVE',
    knobs: [
      { key: 'attack', label: 'ATTACK', color: '#5cb85c', log: true, fmt: ms },
      { key: 'decay', label: 'DECAY', color: '#5cb85c', log: true, fmt: ms },
      { key: 'sustain', label: 'SUSTAIN', color: '#5cb85c', fmt: pct },
      { key: 'release', label: 'RELEASE', color: '#5cb85c', log: true, fmt: ms },
    ],
  },
  {
    title: 'STIMME',
    mono: true,
    knobs: [
      { key: 'glide', label: 'GLIDE', color: '#9b6bd1', fmt: ms },
      { key: 'vel', label: 'VELO', color: '#d965a8', fmt: pct },
      { key: 'level', label: 'LEVEL', color: '#d9534f', fmt: (v) => `${v > 0 ? '+' : ''}${v.toFixed(1)} dB` },
    ],
  },
];

function toNorm(spec: KnobSpec, v: number): number {
  const [lo, hi] = SYNTH_RANGES[spec.key];
  if (spec.log) return Math.log(v / lo) / Math.log(hi / lo);
  return (v - lo) / (hi - lo);
}

function fromNorm(spec: KnobSpec, n: number): number {
  const [lo, hi] = SYNTH_RANGES[spec.key];
  const v = spec.log ? lo * Math.pow(hi / lo, n) : lo + (hi - lo) * n;
  return spec.key === 'semi2' ? Math.round(v) : v;
}

/** Öffnet das Instrument-Fenster der Spur. onChange: nach jeder Änderung (z. B. Kopfzeile der Piano Roll) */
export function instrumentSheet(app: App, trackId: string, onChange: () => void = () => {}): Promise<void> {
  return new Promise((resolve) => {
    const track = app.track(trackId);
    if (!track?.instrument) return resolve();
    app.live.warm(track);
    const back = document.createElement('div');
    back.className = 'inst-backdrop';
    const panel = document.createElement('div');
    panel.className = 'inst-panel';
    back.append(panel);
    const inst = (): Instrument | undefined => app.track(trackId)?.instrument;
    // VST3/CLAP-Instrumente gibt es nur in der Desktop-App
    const pluginsHere = app.engine.hostsPlugins;
    let readout: HTMLElement;
    const say = (msg: string) => {
      readout.textContent = msg;
    };
    const changed = () => {
      app.changed();
      const t = app.track(trackId);
      if (t) app.live.refresh(t);
      onChange();
    };
    const close = () => {
      back.remove();
      document.removeEventListener('keydown', onKey, true);
      resolve();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopImmediatePropagation();
        close();
      }
    };

    const build = () => {
      const i = inst();
      if (!i) return close();
      const t = app.track(trackId)!;
      panel.innerHTML = `
        <div class="inst-head">
          <div class="inst-name" style="--c:${t.color}"><b></b><small>${i.kind === 'sampler' ? 'SAMPLER' : i.kind === 'plugin' ? 'VST3 / CLAP' : i.kind === 'koloss' ? 'KOLOSS · WAVETABLE-SYNTH' : 'SYNTH · 2 OSZ · 24 dB'}</small></div>
          <div class="inst-kind">
            <button class="pr-btn ${i.kind === 'koloss' ? 'on' : ''}" data-act="koloss" title="Großer Synth: Wavetables, Unisono, 2 Filter, Modulationsmatrix, Arpeggiator, Effekte">KOLOSS</button>
            <button class="pr-btn ${i.kind === 'synth' ? 'on' : ''}" data-act="synth" title="Kleiner Synth: 2 Oszillatoren, ein Filter">SYNTH</button>
            <button class="pr-btn ${i.kind === 'sampler' ? 'on' : ''}" data-act="sampler">SAMPLER</button>
            ${pluginsHere || i.kind === 'plugin' ? `<button class="pr-btn ${i.kind === 'plugin' ? 'on' : ''}" data-act="plugin" title="VST3- oder CLAP-Instrument (Desktop-App)">PLUGIN</button>` : ''}
          </div>
          ${i.kind === 'koloss' ? '<button class="pr-btn inst-step" data-act="prev" title="Voriges Preset">◀</button>' : ''}
          <button class="pr-btn inst-preset" data-act="preset"><small>PRESET</small><b></b></button>
          ${i.kind === 'koloss' ? '<button class="pr-btn inst-step" data-act="next" title="Nächstes Preset">▶</button>' : ''}
          <div class="pr-lcd inst-lcd"></div>
          <button class="pr-btn pr-close" data-act="close" title="Schließen (Esc)">✕</button>
        </div>
        <div class="inst-body"></div>
        <div class="inst-keys"></div>`;
      panel.querySelector('.inst-name b')!.textContent = t.name;
      panel.querySelector('.inst-preset b')!.textContent = i.kind === 'sampler' ? i.sampler?.name ?? '—' : i.kind === 'plugin' ? i.plugin?.name ?? '—' : i.preset || '—';
      readout = panel.querySelector('.inst-lcd')!;
      readout.textContent = i.kind === 'sampler' ? 'Sample aus einem Clip der Session' : i.kind === 'plugin' ? 'Klang im Editor des Plugins einstellen' : 'Regler ziehen · Doppeltipp = Preset-Wert';
      const body = panel.querySelector<HTMLElement>('.inst-body')!;
      panel.classList.toggle('inst-koloss', i.kind === 'koloss');
      if (i.kind === 'koloss') buildKoloss({ app, trackId, body, say, changed, rebuild: build });
      else if (i.kind === 'synth') buildSynth(body, i);
      else if (i.kind === 'plugin') buildPlugin(body, i);
      else buildSampler(body, i);
      buildKeys(panel.querySelector<HTMLElement>('.inst-keys')!);
    };

    const knob = (spec: KnobSpec, value: number, def: number, set: (v: number) => void): HTMLElement => {
      const k = new RotaryKnob({ label: spec.label, color: spec.color, size: 'sm', def: toNorm(spec, def) });
      k.set(toNorm(spec, value));
      k.onChange = (n) => {
        const v = fromNorm(spec, n);
        set(v);
        say(`${spec.label}  ${spec.fmt(v)}`);
        changed();
      };
      k.onTouch = (on) => {
        if (on) say(`${spec.label}  ${spec.fmt(fromNorm(spec, k.norm))}`);
      };
      return k.el;
    };

    const buildSynth = (body: HTMLElement, i: Instrument) => {
      const s = i.synth;
      const def = synthPreset(i.preset);
      for (const sec of SECTIONS) {
        const box = document.createElement('section');
        box.className = 'inst-sec';
        box.innerHTML = `<h4>${sec.title}</h4><div class="inst-row"></div>`;
        const row = box.querySelector<HTMLElement>('.inst-row')!;
        for (const w of sec.waves ?? []) {
          const b = document.createElement('button');
          b.className = 'pr-btn inst-wave';
          const label = () => `<small>OSZ ${w === 'wave1' ? 1 : 2}</small><b>${WAVE_LABEL[s[w]]}</b>`;
          b.innerHTML = label();
          b.title = 'Wellenform: antippen wechselt (Säge, Rechteck, Dreieck, Sinus)';
          b.onclick = () => {
            s[w] = WAVES[(WAVES.indexOf(s[w]) + 1) % WAVES.length] as Wave;
            b.innerHTML = label();
            say(`OSZ ${w === 'wave1' ? 1 : 2}  ${WAVE_LABEL[s[w]]}`);
            changed();
          };
          row.append(b);
        }
        if (sec.mono) {
          const b = document.createElement('button');
          b.className = 'pr-btn inst-wave' + (s.mono ? ' on' : '');
          b.innerHTML = '<small>MODUS</small><b></b>';
          const lbl = () => (b.querySelector('b')!.textContent = s.mono ? 'MONO' : 'POLY');
          lbl();
          b.title = 'Mono: überlappende Noten gleiten (Legato, Glide); Poly: jede Note eigene Stimme';
          b.onclick = () => {
            s.mono = !s.mono;
            b.classList.toggle('on', s.mono);
            lbl();
            say(s.mono ? 'MONO · Legato mit Glide' : 'POLY');
            changed();
          };
          row.append(b);
        }
        for (const spec of sec.knobs) row.append(knob(spec, s[spec.key] as number, def[spec.key] as number, (v) => ((s as unknown as Record<string, number>)[spec.key] = v)));
        body.append(box);
      }
    };

    const buildSampler = (body: HTMLElement, i: Instrument) => {
      const sm = i.sampler!;
      const box = document.createElement('section');
      box.className = 'inst-sec inst-sec-wide';
      box.innerHTML = `<h4>SAMPLE</h4><div class="inst-row"></div>`;
      const row = box.querySelector<HTMLElement>('.inst-row')!;
      const pick = document.createElement('button');
      pick.className = 'pr-btn inst-sample';
      pick.innerHTML = `<small>AUS CLIP</small><b></b>`;
      pick.querySelector('b')!.textContent = sm.name;
      pick.onclick = () => void chooseSample(pick);
      row.append(pick);
      const one = document.createElement('button');
      one.className = 'pr-btn inst-wave' + (sm.oneShot ? ' on' : '');
      one.innerHTML = `<small>MODUS</small><b>${sm.oneShot ? 'ONE-SHOT' : 'HALTEN'}</b>`;
      one.title = 'One-Shot: spielt immer ganz (Drums); Halten: endet mit der Note';
      one.onclick = () => {
        sm.oneShot = !sm.oneShot;
        one.classList.toggle('on', sm.oneShot);
        one.querySelector('b')!.textContent = sm.oneShot ? 'ONE-SHOT' : 'HALTEN';
        changed();
      };
      row.append(one);
      const rootK = new RotaryKnob({ label: 'ROOT', color: '#e8a33d', size: 'sm', def: 60 / 127 });
      rootK.set(sm.root / 127);
      rootK.onChange = (n) => {
        sm.root = Math.round(n * 127);
        say(`ROOT  ${noteName(sm.root)} (klingt original)`);
        changed();
      };
      row.append(rootK.el);
      const simple = (key: 'attack' | 'release' | 'level', label: string, lo: number, hi: number, log: boolean, fmt: (v: number) => string, def: number) => {
        const k = new RotaryKnob({ label, color: key === 'level' ? '#d9534f' : '#5cb85c', size: 'sm', def: log ? Math.log(def / lo) / Math.log(hi / lo) : (def - lo) / (hi - lo) });
        const norm = (v: number) => (log ? Math.log(v / lo) / Math.log(hi / lo) : (v - lo) / (hi - lo));
        k.set(norm(sm[key]));
        k.onChange = (n) => {
          sm[key] = log ? lo * Math.pow(hi / lo, n) : lo + (hi - lo) * n;
          say(`${label}  ${fmt(sm[key])}`);
          changed();
        };
        row.append(k.el);
      };
      simple('attack', 'ATTACK', 0.001, 4, true, ms, 0.002);
      simple('release', 'RELEASE', 0.005, 6, true, ms, 0.15);
      simple('level', 'LEVEL', -24, 6, false, (v) => `${v.toFixed(1)} dB`, 0);
      body.append(box);
      // Glide/Mono gelten auch für den Sampler (Slide-Noten, Legato)
      const voice = SECTIONS[3];
      const vbox = document.createElement('section');
      vbox.className = 'inst-sec';
      vbox.innerHTML = `<h4>STIMME</h4><div class="inst-row"></div>`;
      const vrow = vbox.querySelector<HTMLElement>('.inst-row')!;
      const s = i.synth;
      const mono = document.createElement('button');
      mono.className = 'pr-btn inst-wave' + (s.mono ? ' on' : '');
      mono.innerHTML = `<small>MODUS</small><b>${s.mono ? 'MONO' : 'POLY'}</b>`;
      mono.onclick = () => {
        s.mono = !s.mono;
        mono.classList.toggle('on', s.mono);
        mono.querySelector('b')!.textContent = s.mono ? 'MONO' : 'POLY';
        changed();
      };
      vrow.append(mono, knob(voice.knobs[0], s.glide, 0.08, (v) => (s.glide = v)));
      body.append(vbox);
    };

    // ---------- VST3/CLAP-Instrument (Desktop-App) ----------

    const editor = () => {
      const t = app.track(trackId);
      const p = t?.instrument?.plugin;
      if (!t || !p || !pluginsHere) return;
      (app.engine as NativeEngine).openPluginEditor(t.id, 'inst', `${p.name} · ${t.name}`).catch((e) => say(`${p.name}: ${e}`));
    };

    const buildPlugin = (body: HTMLElement, i: Instrument) => {
      const p = i.plugin;
      const err = pluginsHere ? app.engine.pluginError(trackId, 'inst') : undefined;
      const sec = document.createElement('div');
      sec.className = 'inst-sec inst-plugin';
      sec.innerHTML = `<h4>INSTRUMENT-PLUGIN</h4>
        <div class="inst-plug-face">
          <div class="inst-plug-name"><b></b><small></small></div>
          <button class="pr-btn inst-sample" data-act="choose-plugin"><small>PLUGIN</small><b>WÄHLEN …</b></button>
          <button class="pr-btn inst-sample" data-act="editor" ${p && pluginsHere ? '' : 'disabled'}><small>OBERFLÄCHE</small><b>EDITOR</b></button>
        </div>
        <p class="inst-plug-note"></p>`;
      sec.querySelector('.inst-plug-name b')!.textContent = p?.name ?? 'Kein Plugin';
      sec.querySelector('.inst-plug-name small')!.textContent = p ? `${p.vendor || 'Unbekannt'} · ${p.format.toUpperCase()}` : '';
      sec.querySelector('.inst-plug-note')!.textContent = !pluginsHere
        ? 'VST3/CLAP-Instrumente spielen nur in der Desktop-App. Im Browser bleibt diese Spur stumm; Noten und Plugin-Zustand bleiben erhalten.'
        : err
          ? `⚠ ${err}`
          : 'Noten der MIDI-Clips und das MIDI-Keyboard spielen das Plugin direkt in der Engine (über das Audio-Interface). Der Zustand wird mit der Session gespeichert.';
      body.append(sec);
    };

    let plugCache: PluginEntry[] | null = null;
    const choosePlugin = async (anchor: HTMLElement) => {
      if (!pluginsHere) return say('Nur in der Desktop-App');
      say('Suche Instrumente …');
      try {
        plugCache ??= (await native.plugins(false)).plugins.filter((p) => p.instrument);
      } catch (e) {
        return say(`Suche fehlgeschlagen: ${e}`);
      }
      const list = plugCache;
      if (!list.length) {
        say('Keine VST3/CLAP-Instrumente gefunden');
        const again = await popupMenu(anchor, [{ label: 'Neu suchen (alle Plugin-Ordner)', value: 'rescan' }], 'KEINE INSTRUMENTE');
        if (again) {
          plugCache = null;
          say('Suche läuft …');
          try {
            plugCache = (await native.plugins(true)).plugins.filter((p) => p.instrument);
          } catch (e) {
            return say(`Suche fehlgeschlagen: ${e}`);
          }
          if (plugCache.length) return choosePlugin(anchor);
          say('Keine VST3/CLAP-Instrumente gefunden');
        }
        return;
      }
      say(`${list.length} Instrument${list.length === 1 ? '' : 'e'}`);
      const cur = inst()?.plugin;
      const pick = await popupMenu(
        anchor,
        list.map((p, k) => ({ label: `${p.name} · ${p.vendor || '?'} · ${p.format.toUpperCase()}${p.category ? ` · ${p.category}` : ''}`, value: k, checked: !!cur && cur.path === p.path && cur.id === p.id })),
        'VST3 / CLAP-INSTRUMENT',
      );
      if (pick === null) return;
      const e = list[pick];
      const i = inst();
      const t = app.track(trackId);
      if (!i || !t) return;
      app.allNotesOff();
      i.plugin = { format: e.format, path: e.path, id: e.id, name: e.name, vendor: e.vendor };
      i.kind = 'plugin';
      // Plugins klingen meist stereo
      t.stereo = true;
      app.changed(true);
      onChange();
      build();
      // Gleich die Oberfläche zeigen, wie man es von anderen DAWs kennt
      setTimeout(editor, 400);
    };

    const chooseSample = async (anchor: HTMLElement) => {
      const clips = app.project.tracks.flatMap((t) => (t.instrument ? [] : t.clips.filter((c) => !c.midi && app.engine.buffers.has(c.bufferId)).map((c) => ({ t, c }))));
      if (!clips.length) {
        say('Keine Audio-Clips: erst etwas aufnehmen oder importieren');
        return;
      }
      const pickIt = await popupMenu(
        anchor,
        clips.slice(0, 40).map(({ t, c }, k) => ({ label: `${c.name} · ${t.name} · ${c.duration.toFixed(1)} s`, value: k })),
        'Sample aus Clip',
      );
      if (pickIt === null) return;
      const { c } = clips[pickIt];
      const i = inst();
      if (!i) return;
      i.sampler = { bufferId: c.bufferId, offset: c.offset, duration: Math.min(c.duration, 20), name: c.name, root: i.sampler?.root ?? 60, attack: i.sampler?.attack ?? 0.002, release: i.sampler?.release ?? 0.15, oneShot: i.sampler?.oneShot ?? false, level: i.sampler?.level ?? 0 };
      i.kind = 'sampler';
      changed();
      build();
    };

    const buildKeys = (box: HTMLElement) => {
      // Zwei Oktaven ab C2 (48) zum Anspielen, wie die Mini-Klaviatur auf einer Frontplatte
      const base = 48;
      const whites = [0, 2, 4, 5, 7, 9, 11];
      let html = '';
      for (let o = 0; o < 2; o++) for (const w of whites) html += `<button class="ik-w" data-p="${base + o * 12 + w}"></button>`;
      html += `<button class="ik-w" data-p="${base + 24}"></button>`;
      const blacks = [1, 3, 6, 8, 10];
      const pos: Record<number, number> = { 1: 1, 3: 2, 6: 4, 8: 5, 10: 6 };
      for (let o = 0; o < 2; o++) for (const b of blacks) html += `<button class="ik-b" data-p="${base + o * 12 + b}" style="--k:${o * 7 + pos[b]}"></button>`;
      box.innerHTML = html;
      // Gehaltene Tasten klingen, bis der Finger hochgeht (mehrere Finger = Akkord)
      const held = new Map<number, number>();
      box.addEventListener('pointerdown', (e) => {
        const p = Number((e.target as HTMLElement).dataset.p);
        if (!Number.isFinite(p)) return;
        e.preventDefault();
        const t = app.track(trackId);
        if (!t) return;
        held.set(e.pointerId, p);
        app.noteOn(p, 100, performance.now(), t);
        say(noteName(p));
      });
      const up = (e: PointerEvent): void => {
        const p = held.get(e.pointerId);
        if (p === undefined) return;
        held.delete(e.pointerId);
        app.noteOff(p);
      };
      box.addEventListener('pointerup', up);
      box.addEventListener('pointercancel', up);
      box.addEventListener('pointerleave', up);
    };

    panel.addEventListener('click', async (e) => {
      const b = (e.target as HTMLElement).closest<HTMLElement>('button[data-act]');
      if (!b) return;
      const i = inst();
      if (!i) return;
      const act = b.dataset.act;
      if (act === 'close') close();
      else if (act === 'plugin' && i.kind !== 'plugin') {
        if (i.plugin && pluginsHere) {
          app.allNotesOff();
          i.kind = 'plugin';
          changed();
          build();
        } else await choosePlugin(b);
      } else if (act === 'choose-plugin') await choosePlugin(b);
      else if (act === 'editor') editor();
      else if (act === 'koloss' && i.kind !== 'koloss') {
        app.allNotesOff();
        // Erstes Mal: den bisherigen Klang des kleinen Synths übernehmen
        if (!i.koloss) {
          const known = KOLOSS_PRESETS.find((p) => p.name === i.preset);
          i.koloss = known ? kolossPreset(i.preset) : fromSimple(i.synth);
        }
        i.kind = 'koloss';
        // Unisono-Breite und Effekte klingen stereo
        const t = app.track(trackId);
        if (t) t.stereo = true;
        app.changed(true);
        onChange();
        build();
      } else if ((act === 'prev' || act === 'next') && i.kind === 'koloss') {
        const pr = stepKolossPreset(i.preset, act === 'next' ? 1 : -1);
        i.koloss = structuredClone(pr.p);
        i.preset = pr.name;
        changed();
        build();
        say(`${pr.name} · ${pr.cat}`);
      } else if (act === 'synth' && i.kind !== 'synth') {
        app.allNotesOff();
        i.kind = 'synth';
        changed();
        build();
      } else if (act === 'sampler' && i.kind !== 'sampler') {
        if (i.sampler) {
          i.kind = 'sampler';
          changed();
          build();
        } else await chooseSample(b);
      } else if (act === 'preset') {
        if (i.kind === 'sampler') return void chooseSample(b);
        if (i.kind === 'plugin') return void choosePlugin(b);
        if (i.kind === 'koloss') return void showKolossPresets(panel.querySelector<HTMLElement>('.inst-body')!);
        const v = await popupMenu(b, SYNTH_PRESETS.map((p) => ({ label: p.name, value: p.name, checked: p.name === i.preset })), 'Synth-Presets');
        if (!v) return;
        i.synth = synthPreset(v) as SynthParams;
        i.preset = v;
        changed();
        build();
      }
    });
    back.addEventListener('pointerdown', (e) => e.target === back && close());
    document.addEventListener('keydown', onKey, true);
    build();
    document.body.append(back);
  });
}
