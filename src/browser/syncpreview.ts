// Vorhören im Takt (SYNC im Dateibrowser): Loops laufen im Session-Tempo (gedehnt wie Warp) und
// setzen auf dem nächsten Schlag phasenrichtig zum laufenden Playback ein, One-Shots auf dem
// nächsten Schlag. Spielt über Web Audio, damit der Einsatz sampelgenau geplant werden kann.
import { bpmFromLength, bpmFromName, guessMode, warpFactorOk, type WarpMode } from '../warp';

export interface LoopInfo {
  /** Tempo des Originals */
  bpm: number;
  /** Länge in Schlägen (ganze Zahl) */
  beats: number;
  mode: WarpMode;
}

/**
 * Ist die Datei ein Loop? Tempo aus dem Namen ("… 120 BPM"), sonst bei "loop" im Namen aus der
 * Länge geschätzt. Kürzer als ein Schlag = One-Shot.
 */
export function loopInfo(name: string, duration: number, beatsPerBar: number, sessionBpm: number): LoopInfo | null {
  let bpm = bpmFromName(name);
  if (!bpm && /loop|groove|beat\b|break/i.test(name)) bpm = bpmFromLength(duration, beatsPerBar, sessionBpm)?.bpm ?? null;
  if (!bpm || !warpFactorOk(bpm, sessionBpm)) return null;
  const beats = Math.round((duration * bpm) / 60);
  if (beats < 1) return null;
  return { bpm, beats, mode: guessMode(name) };
}

/**
 * Wann und wo der Vorhör-Klang einsetzt, wenn das Playback gerade an `pos` (hörbar, Sekunden) steht:
 * auf dem nächsten Schlag, der mindestens `lead` Sekunden entfernt ist. Ein Loop der Länge
 * `loopLen` startet dort an der Stelle, an der er stünde, wenn er seit Takt 1 durchliefe.
 * `wait` = Sekunden bis zum Einsatz, `offset` = Startpunkt im Loop.
 */
export function syncStart(pos: number, bpm: number, loopLen: number | null, lead: number): { wait: number; offset: number } {
  const beat = 60 / bpm;
  const at = Math.ceil((pos + lead) / beat - 1e-6) * beat;
  const offset = loopLen ? ((at % loopLen) + loopLen) % loopLen : 0;
  return { wait: at - pos, offset };
}

export interface PreviewClock {
  /** Läuft das Playback? */
  playing: boolean;
  /** Hörbare Position in Sekunden */
  position(): number;
  bpm: number;
}

/** Ein laufender Vorhör-Klang */
interface Voice {
  src: AudioBufferSourceNode;
  /** ctx-Zeit, zu der Offset 0 des Puffers erklänge (für die Anzeige) */
  t0: number;
  /** Erster hörbarer Zeitpunkt (ctx-Zeit) */
  startAt: number;
  len: number;
  loop: boolean;
}

export class SyncPreview {
  private voice: Voice | null = null;
  private gain: GainNode | null = null;
  private lastPos = 0;
  private wasPlaying = false;
  private buf: AudioBuffer | null = null;
  private loopLen: number | null = null;
  onEnded: () => void = () => {};

  constructor(
    private ctx: () => AudioContext,
    private clock: PreviewClock,
  ) {}

  private get out(): GainNode {
    const ctx = this.ctx();
    if (!this.gain || this.gain.context !== ctx) {
      this.gain = ctx.createGain();
      this.gain.connect(ctx.destination);
    }
    return this.gain;
  }

  set volume(v: number) {
    // Wie das <audio>-Element: linear 0 … 1
    if (this.gain) this.gain.gain.value = v;
    this.vol = v;
  }
  private vol = 0.8;

  get active(): boolean {
    return !!this.voice;
  }

  /** Fortschritt 0 … 1 im (gedehnten) Puffer, null = still oder noch vor dem Einsatz */
  progress(): number | null {
    const v = this.voice;
    if (!v) return null;
    const t = this.ctx().currentTime;
    if (t < v.startAt) return null;
    const p = (t - v.t0) / v.len;
    return v.loop ? p - Math.floor(p) : Math.min(1, p);
  }

  /**
   * Puffer abspielen. loopLen: Länge des Loops im Session-Tempo (Puffer ist schon gedehnt), null =
   * One-Shot. from: Startpunkt in s, nur ohne laufendes Playback (Antippen in der Wellenform).
   */
  play(buf: AudioBuffer, loopLen: number | null, from = 0): void {
    this.buf = buf;
    this.loopLen = loopLen;
    this.start(from);
  }

  private start(from: number): void {
    this.stopVoice();
    const buf = this.buf;
    if (!buf) return;
    const ctx = this.ctx();
    if (ctx.state === 'suspended') void ctx.resume();
    const lat = (ctx.outputLatency || 0) + (ctx.baseLatency || 0);
    const now = ctx.currentTime;
    let at = now + 0.01;
    let offset = Math.min(from, buf.duration);
    const loop = this.loopLen !== null;
    const len = loop ? this.loopLen! : buf.duration;
    if (this.clock.playing) {
      // Einsatz hörbar auf dem nächsten Schlag: ctx-Zeit minus Ausgangslatenz dieses Kontexts
      const pos = this.clock.position();
      const s = syncStart(pos, this.clock.bpm, this.loopLen, lat + 0.03);
      at = now + s.wait - lat;
      offset = s.offset;
      this.lastPos = pos;
    }
    this.wasPlaying = this.clock.playing;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    if (loop) {
      src.loop = true;
      src.loopStart = 0;
      src.loopEnd = Math.min(len, buf.duration);
    }
    src.connect(this.out);
    this.out.gain.value = this.vol;
    src.start(at, offset);
    const voice: Voice = { src, t0: at - offset, startAt: at, len, loop };
    src.onended = () => {
      if (this.voice !== voice) return;
      this.voice = null;
      this.onEnded();
    };
    this.voice = voice;
  }

  /**
   * Pro Bild aufrufen, solange etwas klingt: Loop-Sprung oder Start des Playbacks → neu im Takt
   * einsetzen, Stopp des Playbacks → Vorhören aus. Liefert false, wenn nichts mehr klingt.
   */
  tick(): boolean {
    if (!this.voice) return false;
    const playing = this.clock.playing;
    if (this.wasPlaying && !playing) {
      this.stop();
      return false;
    }
    if (playing) {
      const pos = this.clock.position();
      const jumped = pos < this.lastPos - 0.05 || pos > this.lastPos + 1;
      this.lastPos = pos;
      // Nur Loops laufen weiter mit; ein One-Shot spielt einfach aus
      if ((!this.wasPlaying || jumped) && this.loopLen !== null) this.start(0);
    }
    this.wasPlaying = playing;
    return !!this.voice;
  }

  private stopVoice(): void {
    const v = this.voice;
    this.voice = null;
    if (!v) return;
    try {
      v.src.stop();
    } catch {
      // schon aus
    }
    v.src.disconnect();
  }

  stop(): void {
    const had = !!this.voice;
    this.stopVoice();
    if (had) this.onEnded();
  }
}

