// Audio-Engine: Kanalzüge, Wiedergabe, Metronom und Aufnahme auf Basis der Web Audio API.
import { type Project, type Track, dbToGain, isAudible } from '../model';

interface Channel {
  input: GainNode;
  fader: GainNode;
  mute: GainNode;
  pan: StereoPannerNode;
  meter: AnalyserNode;
}

export interface RecordResult {
  buffer: AudioBuffer;
  /** Timeline-Position (s) des ersten Samples, bereits latenzkorrigiert */
  start: number;
}

export class AudioEngine {
  readonly ctx: AudioContext;
  readonly master: GainNode;
  readonly masterMeters: [AnalyserNode, AnalyserNode];
  readonly inputMeter: AnalyserNode;
  readonly buffers = new Map<string, AudioBuffer>();

  private channels = new Map<string, Channel>();
  private sources: AudioBufferSourceNode[] = [];
  private startCtxTime = 0;
  private startPos = 0;
  private _playing = false;

  // Metronom
  private clickGain: GainNode;
  private metroTimer: number | null = null;
  private nextBeat = 0;

  // Aufnahme
  private micStream: MediaStream | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private recorder: AudioWorkletNode | null = null;
  private workletLoaded = false;
  private recChunks: Float32Array[] = [];
  private recFirstTime = 0;
  private recDone: (() => void) | null = null;
  private _recording = false;

  constructor() {
    this.ctx = new AudioContext({ latencyHint: 'interactive' });
    this.master = this.ctx.createGain();
    const split = this.ctx.createChannelSplitter(2);
    const l = this.makeAnalyser();
    const r = this.makeAnalyser();
    this.master.connect(this.ctx.destination);
    this.master.connect(split);
    split.connect(l, 0);
    split.connect(r, 1);
    this.masterMeters = [l, r];
    this.inputMeter = this.makeAnalyser();
    this.clickGain = this.ctx.createGain();
    this.clickGain.gain.value = 0.5;
    this.clickGain.connect(this.ctx.destination);
  }

  private makeAnalyser(): AnalyserNode {
    const a = this.ctx.createAnalyser();
    a.fftSize = 1024;
    a.smoothingTimeConstant = 0;
    return a;
  }

  get playing(): boolean {
    return this._playing;
  }
  get recording(): boolean {
    return this._recording;
  }

  async resume(): Promise<void> {
    if (this.ctx.state !== 'running') await this.ctx.resume();
  }

  /** Geschätzte Ausgangslatenz in Sekunden (Weg Engine → Lautsprecher). */
  get outputLatency(): number {
    return (this.ctx.outputLatency || 0) + (this.ctx.baseLatency || 0);
  }

  /** Automatische Schätzung der Roundtrip-Latenz in ms (Ausgang + Eingang). */
  estimateLatencyMs(): number {
    let input = 0.01;
    const track = this.micStream?.getAudioTracks()[0];
    const s = track?.getSettings() as MediaTrackSettings & { latency?: number };
    if (s && typeof s.latency === 'number') input = s.latency;
    return Math.round((this.outputLatency + input) * 1000);
  }

  meterFor(trackId: string): AnalyserNode | undefined {
    return this.channels.get(trackId)?.meter;
  }

  /** Gleicht die Kanalzüge mit dem Projekt ab (Lautstärke, Pan, Mute/Solo). */
  sync(p: Project): void {
    const ids = new Set(p.tracks.map((t) => t.id));
    for (const [id, ch] of this.channels) {
      if (!ids.has(id)) {
        ch.pan.disconnect();
        this.channels.delete(id);
      }
    }
    for (const t of p.tracks) {
      const ch = this.channels.get(t.id) ?? this.createChannel(t.id);
      const now = this.ctx.currentTime;
      ch.fader.gain.setTargetAtTime(dbToGain(t.volumeDb), now, 0.01);
      ch.pan.pan.setTargetAtTime(t.pan, now, 0.01);
      ch.mute.gain.setTargetAtTime(isAudible(p, t) ? 1 : 0, now, 0.005);
    }
    this.master.gain.setTargetAtTime(dbToGain(p.masterDb), this.ctx.currentTime, 0.01);
  }

  private createChannel(id: string): Channel {
    const input = this.ctx.createGain();
    const fader = this.ctx.createGain();
    const mute = this.ctx.createGain();
    const pan = this.ctx.createStereoPanner();
    const meter = this.makeAnalyser();
    input.connect(fader).connect(mute).connect(pan).connect(this.master);
    mute.connect(meter);
    const ch = { input, fader, mute, pan, meter };
    this.channels.set(id, ch);
    return ch;
  }

  /** Aktuelle (hörbare) Wiedergabeposition in Sekunden. */
  position(): number {
    if (!this._playing) return this.startPos;
    const t = this.ctx.currentTime - this.startCtxTime - this.outputLatency;
    return this.startPos + Math.max(0, t);
  }

  play(p: Project, from: number): void {
    this.stopSources();
    this.sync(p);
    const t0 = this.ctx.currentTime + 0.06;
    for (const track of p.tracks) this.scheduleTrack(track, from, t0);
    this.startCtxTime = t0;
    this.startPos = from;
    this._playing = true;
    if (p.metronome) this.startMetronome(p, from, t0);
  }

  private scheduleTrack(track: Track, from: number, t0: number): void {
    const ch = this.channels.get(track.id);
    if (!ch) return;
    for (const c of track.clips) {
      const buf = this.buffers.get(c.bufferId);
      if (!buf || c.start + c.duration <= from) continue;
      const skip = Math.max(0, from - c.start);
      const src = this.ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ch.input);
      src.start(t0 + Math.max(0, c.start - from), c.offset + skip, c.duration - skip);
      this.sources.push(src);
    }
  }

  stop(): void {
    if (this._playing) this.startPos = this.position();
    this.stopSources();
    this.stopMetronome();
    this._playing = false;
  }

  seek(pos: number): void {
    this.startPos = Math.max(0, pos);
  }

  private stopSources(): void {
    for (const s of this.sources) {
      try {
        s.stop();
      } catch {
        /* schon gestoppt */
      }
      s.disconnect();
    }
    this.sources = [];
  }

  // ---------- Metronom ----------

  private metroProject: Project | null = null;

  /** Metronom live an/aus schalten, während die Wiedergabe läuft. */
  setMetronome(p: Project): void {
    if (!this._playing) return;
    if (p.metronome) {
      if (this.metroTimer === null) this.startMetronome(p, this.position(), this.ctx.currentTime);
    } else this.stopMetronome();
  }

  private startMetronome(p: Project, from: number, t0: number): void {
    this.stopMetronome();
    this.metroProject = p;
    const beat = 60 / p.bpm;
    this.nextBeat = Math.ceil(from / beat - 1e-6);
    const startPos = from;
    const tick = () => {
      const proj = this.metroProject!;
      const beatLen = 60 / proj.bpm;
      const horizon = this.ctx.currentTime + 0.12;
      for (;;) {
        const when = t0 + (this.nextBeat * beatLen - startPos);
        if (when > horizon) break;
        if (when >= this.ctx.currentTime - 0.01) {
          const beatInBar = ((this.nextBeat % proj.beatsPerBar) + proj.beatsPerBar) % proj.beatsPerBar;
          this.click(when, beatInBar === 0);
        }
        this.nextBeat++;
      }
    };
    tick();
    this.metroTimer = window.setInterval(tick, 25);
  }

  private stopMetronome(): void {
    if (this.metroTimer !== null) clearInterval(this.metroTimer);
    this.metroTimer = null;
  }

  /** Kurzer Klick, wie ein klassisches Studio-Metronom (Bar-Eins höher). */
  click(when: number, accent: boolean, dest: AudioNode = this.clickGain): void {
    const osc = this.ctx.createOscillator();
    const env = this.ctx.createGain();
    osc.type = 'square';
    osc.frequency.value = accent ? 1760 : 1175;
    env.gain.setValueAtTime(0, when);
    env.gain.linearRampToValueAtTime(accent ? 0.9 : 0.6, when + 0.001);
    env.gain.exponentialRampToValueAtTime(0.001, when + 0.05);
    osc.connect(env).connect(dest);
    osc.start(when);
    osc.stop(when + 0.06);
  }

  // ---------- Aufnahme ----------

  async openMic(): Promise<void> {
    if (this.micStream) return;
    this.micStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        // Für Musik wollen wir das Rohsignal, keine Sprach-Optimierungen
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    });
    if (!this.workletLoaded) {
      await this.ctx.audioWorklet.addModule(`${import.meta.env.BASE_URL}recorder-worklet.js`);
      this.workletLoaded = true;
    }
    this.micSource = this.ctx.createMediaStreamSource(this.micStream);
    this.recorder = new AudioWorkletNode(this.ctx, 'recorder-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 0,
      channelCount: 1,
      channelCountMode: 'explicit',
    });
    this.recorder.port.onmessage = (e: MessageEvent) => {
      const m = e.data;
      if (m.type === 'start') this.recFirstTime = m.time;
      else if (m.type === 'chunk') this.recChunks.push(m.data);
      else if (m.type === 'done') this.recDone?.();
    };
    this.micSource.connect(this.recorder);
    this.micSource.connect(this.inputMeter);
  }

  get micOpen(): boolean {
    return this.micStream !== null;
  }

  closeMic(): void {
    this.micStream?.getTracks().forEach((t) => t.stop());
    this.micSource?.disconnect();
    this.recorder?.disconnect();
    this.micStream = null;
    this.micSource = null;
    this.recorder = null;
  }

  /** Startet Aufnahme + Wiedergabe. Mit countIn läuft vorher ein Takt Vorzähler. */
  async startRecording(p: Project, from: number, countIn: boolean): Promise<void> {
    await this.openMic();
    this.recChunks = [];
    this.recFirstTime = 0;
    this._recording = true;
    this.recorder!.port.postMessage('start');
    const beat = 60 / p.bpm;
    const pre = countIn ? beat * p.beatsPerBar : 0;
    this.play(p, from - pre);
    if (countIn && !p.metronome) {
      for (let i = 0; i < p.beatsPerBar; i++) this.click(this.startCtxTime + i * beat, i === 0);
    }
  }

  /** Stoppt Aufnahme + Wiedergabe und liefert den latenzkorrigierten Take. */
  async stopRecording(latencyMs: number): Promise<RecordResult | null> {
    const t0 = this.startCtxTime;
    const pos0 = this.startPos;
    const done = new Promise<void>((r) => (this.recDone = r));
    this.recorder!.port.postMessage('stop');
    await done;
    this._recording = false;
    this.stop();
    const length = this.recChunks.reduce((n, c) => n + c.length, 0);
    if (length === 0) return null;
    const buffer = new AudioBuffer({ length, numberOfChannels: 1, sampleRate: this.ctx.sampleRate });
    const data = buffer.getChannelData(0);
    let o = 0;
    for (const c of this.recChunks) {
      data.set(c, o);
      o += c.length;
    }
    this.recChunks = [];
    // Das erste Sample kam zur Kontextzeit recFirstTime an. Gehört hat der Musiker zu dem
    // Zeitpunkt aber Audio, das um die Roundtrip-Latenz früher abgespielt wurde.
    const start = pos0 + (this.recFirstTime - t0) - latencyMs / 1000;
    return { buffer, start };
  }

  /**
   * Misst die Roundtrip-Latenz per Loopback: Klicks über den Lautsprecher abspielen und
   * über das Mikrofon wieder einfangen. Auf Android funktioniert das mit dem eingebauten
   * Lautsprecher + Mikrofon. Ergebnis in ms oder null, wenn nichts erkannt wurde.
   */
  async measureLatency(): Promise<number | null> {
    await this.openMic();
    const clicks = 6;
    const interval = 0.4;
    this.recChunks = [];
    const done = new Promise<void>((r) => (this.recDone = r));
    this.recorder!.port.postMessage('start');
    // kurz warten, bis der Worklet den Startzeitpunkt kennt
    await new Promise((r) => setTimeout(r, 150));
    const t0 = this.ctx.currentTime + 0.1;
    const loud = this.ctx.createGain();
    loud.gain.value = 1;
    loud.connect(this.ctx.destination);
    const times: number[] = [];
    for (let i = 0; i < clicks; i++) {
      const when = t0 + i * interval;
      times.push(when);
      this.click(when, true, loud);
    }
    await new Promise((r) => setTimeout(r, (0.1 + clicks * interval + 0.4) * 1000));
    this.recorder!.port.postMessage('stop');
    await done;
    loud.disconnect();
    const sr = this.ctx.sampleRate;
    const all = new Float32Array(this.recChunks.reduce((n, c) => n + c.length, 0));
    let o = 0;
    for (const c of this.recChunks) {
      all.set(c, o);
      o += c.length;
    }
    this.recChunks = [];
    let peak = 0;
    for (const v of all) peak = Math.max(peak, Math.abs(v));
    if (peak < 0.02) return null;
    const thr = peak * 0.4;
    const delays: number[] = [];
    for (const t of times) {
      const from = Math.max(0, Math.floor((t - this.recFirstTime) * sr));
      const to = Math.min(all.length, from + Math.floor(interval * 0.9 * sr));
      for (let i = from; i < to; i++) {
        if (Math.abs(all[i]) > thr) {
          delays.push((i / sr + this.recFirstTime - t) * 1000);
          break;
        }
      }
    }
    if (delays.length < 3) return null;
    delays.sort((a, b) => a - b);
    return Math.round(delays[Math.floor(delays.length / 2)]);
  }
}
