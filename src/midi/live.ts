// Live spielen: Tasten (MIDI-Keyboard, Klaviatur auf dem Bildschirm) gehen sofort an das Instrument
// der Spur. Je Instrument-Spur ein AudioWorklet (synth-worklet.ts) mit denselben Stimmen wie die
// gerechneten Clips. Im Browser hängt er im Kanalzug der Spur (EQ, FX, Fader wirken), in der
// Desktop-App an einer eigenen Web-Audio-Ausgabe (die native Engine kennt noch keine Live-Instrumente).

import type { AudioEngine } from '../audio/engine';
import type { Track } from '../model';
import type { MidiRenderer } from './renderer';
import workletUrl from './synth-worklet.ts?worker&url';

/** So lange klingt ein Anschlag (s), dessen Loslassen kam, bevor der Worklet bereit war */
const TAP_S = 0.12;

interface Slot {
  node: AudioWorkletNode;
  dest: AudioNode;
  /** Zuletzt geschicktes Instrument (JSON), nur Änderungen schicken */
  sent: string;
}

export class LivePlayer {
  private slots = new Map<string, Slot>();
  private loaded = new WeakMap<BaseAudioContext, Promise<boolean>>();
  private ownCtx: AudioContext | null = null;
  /** Gerade gehaltene Tasten je Spur (für Panik und Spurwechsel) */
  private down = new Map<string, Set<number>>();

  constructor(
    private engine: AudioEngine,
    private renderer: MidiRenderer,
  ) {}

  private load(ctx: BaseAudioContext): Promise<boolean> {
    let p = this.loaded.get(ctx);
    if (!p) {
      p = ctx.audioWorklet.addModule(workletUrl).then(
        () => true,
        (e) => {
          console.warn('Live-Synth nicht verfügbar', e);
          return false;
        },
      );
      this.loaded.set(ctx, p);
    }
    return p;
  }

  /** Ausgang für die Spur: Kanalzug (Browser) oder eigene Ausgabe (Desktop) */
  private target(t: Track): { ctx: BaseAudioContext; dest: AudioNode } {
    const input = this.engine.previewInput(t.id);
    if (input) return { ctx: input.context, dest: input };
    this.ownCtx ??= new AudioContext({ latencyHint: 'interactive' });
    return { ctx: this.ownCtx, dest: this.ownCtx.destination };
  }

  private async slot(t: Track, wake = true): Promise<Slot | null> {
    const { ctx, dest } = this.target(t);
    let s = this.slots.get(t.id);
    if (s && s.node.context !== ctx) {
      s.node.disconnect();
      this.slots.delete(t.id);
      s = undefined;
    }
    if (!s) {
      if (!(await this.load(ctx))) return null;
      // Inzwischen von einem anderen Aufruf angelegt
      s = this.slots.get(t.id);
      if (!s) {
        // Stereo: der große Synth (KOLOSS) hat Unisono-Breite und Effekte
        const node = new AudioWorkletNode(ctx, 'live-synth', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
        s = { node, dest, sent: '' };
        node.connect(dest);
        this.slots.set(t.id, s);
      }
    }
    // Kanalzug neu aufgebaut (Mono/Stereo umgeschaltet): neu anstecken
    if (s.dest !== dest) {
      s.node.disconnect();
      s.node.connect(dest);
      s.dest = dest;
    }
    this.send(s, t);
    if (wake && ctx instanceof AudioContext && ctx.state !== 'running') {
      if (ctx === this.ownCtx) void ctx.resume();
      else void this.engine.resume();
    }
    return s;
  }

  /** Instrument und Tempo an den Worklet, wenn sich etwas geändert hat */
  private send(s: Slot, t: Track): void {
    const bpm = this.renderer.bpm;
    const json = JSON.stringify(t.instrument) + bpm;
    if (json === s.sent) return;
    s.sent = json;
    s.node.port.postMessage({ bpm, inst: t.instrument, sample: t.instrument ? this.renderer.sampleFor(t.instrument) : null });
  }

  /** Regler gedreht: klingende Töne übernehmen die neuen Einstellungen sofort */
  refresh(t: Track): void {
    const s = this.slots.get(t.id);
    if (s && t.instrument && t.instrument.kind !== 'plugin') this.send(s, t);
  }

  /**
   * Worklet der Spur schon vorbereiten (Piano Roll oder Instrument-Fenster geöffnet, Spur scharf):
   * Modul laden und Instrument aufbauen, ohne den Audio-Kontext zu wecken. So klingt schon der
   * erste Anschlag sofort und nicht erst nach dem Laden.
   */
  warm(t: Track): void {
    // Desktop-App: nur im Kanalzug vorbereiten, keine eigene Ausgabe dafür öffnen
    if (!t.instrument || t.instrument.kind === 'plugin' || this.slots.has(t.id) || !this.engine.previewInput(t.id)) return;
    void this.slot(t, false);
  }

  /**
   * Eine Taste kurz vorhören (Note setzen, Klaviatur antippen): spielt über den Live-Worklet, der
   * nach len Sekunden gerechnetem Audio selbst loslässt. Nichts wird auf dem Haupt-Thread gerechnet.
   */
  tap(t: Track, p: number, v: number, len: number): void {
    if (!t.instrument) return;
    if (this.engine.liveNote(t, p, v)) {
      setTimeout(() => this.engine.liveNote(t, p, 0), len * 1000);
      return;
    }
    if (t.instrument.kind === 'plugin') return;
    void this.slot(t).then((s) => s?.node.port.postMessage({ on: p, v, hold: len }));
  }

  /** Spuren, deren Instrument die Engine selbst spielt (VST3/CLAP), mit ihren Tasten */
  private native = new Map<string, Track>();

  noteOn(t: Track, p: number, v: number): void {
    if (!t.instrument) return;
    const held = this.down.get(t.id) ?? new Set();
    held.add(p);
    this.down.set(t.id, held);
    if (this.engine.liveNote(t, p, v)) {
      this.native.set(t.id, t);
      return;
    }
    if (t.instrument.kind === 'plugin') return;
    void this.slot(t).then((s) => {
      // Schon wieder losgelassen, während der Worklet noch lud (erster Anschlag, kurzes Antippen):
      // das Loslassen fand keinen Worklet. Der Worklet lässt die Taste nach TAP_S Audio selbst los
      // (gezählt in gerechneten Samples: der erste KOLOSS-Aufbau kann den Audio-Thread kurz aufhalten)
      const hold = this.down.get(t.id)?.has(p) ? undefined : TAP_S;
      s?.node.port.postMessage({ on: p, v, hold });
    });
  }

  noteOff(trackId: string, p: number): void {
    this.down.get(trackId)?.delete(p);
    const nt = this.native.get(trackId);
    if (nt && this.engine.liveNote(nt, p, 0)) return;
    // Ohne Worklet (lädt noch) schickt noteOn das Loslassen hinterher
    this.slots.get(trackId)?.node.port.postMessage({ off: p });
  }

  /** Alle Töne aus (Spurwechsel, Stop, Panik) */
  allOff(trackId?: string): void {
    for (const [id, s] of this.slots) if (!trackId || id === trackId) s.node.port.postMessage({ panic: true });
    for (const [id, t] of this.native) {
      if (trackId && id !== trackId) continue;
      for (const p of this.down.get(id) ?? []) this.engine.liveNote(t, p, 0);
    }
    if (trackId) this.down.delete(trackId);
    else this.down.clear();
  }

  /** Spuren, die es nicht mehr gibt, abbauen */
  prune(alive: Set<string>): void {
    for (const [id, s] of this.slots) {
      if (alive.has(id)) continue;
      s.node.port.postMessage({ panic: true });
      s.node.disconnect();
      this.slots.delete(id);
    }
  }
}
