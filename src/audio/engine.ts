// Audio-Engine: Kanalzüge, Wiedergabe, Metronom und Aufnahme auf Basis der Web Audio API.
import { AUX_COUNT, createReturns, returnActive } from '../aux';
import { createMaster } from '../master';
import { clipGainDb, trackFades } from '../fades';
import { type Clip, type Project, type Track, dbToGain, isAudible } from '../model';
import { clipVoice } from './clipgain';
import { ChannelSends, ReturnChain } from './auxbus';
import { CompChain, wireDynamics } from './compchain';
import { EqChain } from './eqchain';
import { FxRack } from './fxrack';
import { Insert, MasterChain, StereoMatrix, loadMasterDsp } from './masterchain';
import { beatInBar, concatChunks, detectLatency, firstBeatIndex, takeStart } from './dsp';
import { type Range, type Segment, firstSegment, nextSegment, positionAt } from '../timeline';

/** So weit im Voraus (s) wird der nächste Loop-Durchlauf geplant. */
const LOOP_LOOKAHEAD = 0.6;
/** So weit im Voraus (s) plant das Metronom seine Klicks. */
const CLICK_LOOKAHEAD = 0.12;

interface Channel {
  input: GainNode;
  eq: EqChain;
  comp: CompChain;
  /** Aktuelle Reihenfolge: Kompressor vor dem EQ */
  preEq: boolean;
  /** Insert-Effekte hinter EQ/Kompressor, vor dem Fader */
  fx: FxRack;
  fader: GainNode;
  mute: GainNode;
  pan: StereoPannerNode;
  meter: AnalyserNode;
  /** Abgriff vor dem Fader für PRE-Sends; folgt Mute/Solo, damit ein stummer Kanal nichts schickt */
  preTap: GainNode;
  sends: ChannelSends;
}

export interface RecordResult {
  buffer: AudioBuffer;
  /** Timeline-Position (s) des ersten Samples, bereits latenzkorrigiert */
  start: number;
}

export class AudioEngine {
  readonly ctx: AudioContext;
  /** Master-Sektion: Summe aller Kanäle bis zum Ausgang (Bus-Kompressor, Rack, Breite, Fader, Limiter) */
  readonly bus: MasterChain;
  /** Abgriff hinter dem Limiter, links/rechts: genau das, was auch im Export landet */
  readonly masterMeters: [AnalyserNode, AnalyserNode];
  /** MONO-Abhörschalter: nur Lautsprecher, nicht Meter oder Export */
  private monoCheck: Insert;
  private _mono = false;
  /** AUX-Returns A und B, münden vor dem Bus-Kompressor in die Summe */
  readonly returns: ReturnChain[];
  private returnMeters: AnalyserNode[];
  readonly inputMeter: AnalyserNode;
  readonly buffers = new Map<string, AudioBuffer>();

  private channels = new Map<string, Channel>();
  private sources: { src: AudioBufferSourceNode; end: number; clip: Clip; gain: GainNode }[] = [];
  private startCtxTime = 0;
  private startPos = 0;
  private _playing = false;

  // Wiedergabe in Segmenten: ohne Loop eins (bis Stop), mit Loop je Durchlauf eins
  private segments: Segment[] = [];
  private loop: Range | null = null;
  private project: Project | null = null;
  private scheduler: number | null = null;

  // Metronom
  private clickGain: GainNode;
  private metronomeOn = false;
  /** Pro Segment (Index in segments) die bereits geplanten Klicks */
  private clicked = new Map<Segment, number>();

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
    this.bus = new MasterChain(this.ctx, createMaster(), 0);
    this.monoCheck = new Insert(this.ctx);
    this.monoCheck.setProc(new StereoMatrix(this.ctx, 0));
    this.bus.output.connect(this.monoCheck.input);
    this.monoCheck.output.connect(this.ctx.destination);
    const split = this.ctx.createChannelSplitter(2);
    const l = this.makeAnalyser();
    const r = this.makeAnalyser();
    this.bus.output.connect(split);
    split.connect(l, 0);
    split.connect(r, 1);
    this.masterMeters = [l, r];
    this.returns = createReturns().map((ret) => new ReturnChain(this.ctx, ret, false, 120));
    this.returnMeters = this.returns.map((ret) => {
      const m = this.makeAnalyser();
      ret.output.connect(this.bus.input);
      ret.output.connect(m);
      return m;
    });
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

  /** Lädt Bus-Kompressor und Limiter (AudioWorklet). Bis dahin sind beide durchgeschaltet. */
  async loadMasterDsp(): Promise<void> {
    if (await loadMasterDsp(this.ctx)) this.bus.attachDsp();
  }

  get mono(): boolean {
    return this._mono;
  }

  set mono(on: boolean) {
    this._mono = on;
    this.monoCheck.set(on, true);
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

  /** Pegelreduktion des Kanal-Kompressors in dB (positiv). */
  gainReduction(trackId: string): number {
    return this.channels.get(trackId)?.comp.reduction ?? 0;
  }

  returnMeter(index: number): AnalyserNode | undefined {
    return this.returnMeters[index];
  }

  /** Wie viele FX-Module der Spur gerade rechnen (überbrückte zählen nicht). */
  activeFx(trackId: string): number {
    return this.channels.get(trackId)?.fx.activeCount ?? 0;
  }

  /** Gleicht die Kanalzüge mit dem Projekt ab (Lautstärke, Pan, Mute/Solo). */
  sync(p: Project): void {
    const ids = new Set(p.tracks.map((t) => t.id));
    for (const [id, ch] of this.channels) {
      if (!ids.has(id)) {
        ch.pan.disconnect();
        ch.eq.disconnect();
        ch.comp.dispose();
        ch.fx.dispose();
        ch.sends.dispose();
        this.channels.delete(id);
      }
    }
    for (const t of p.tracks) {
      const ch = this.channels.get(t.id) ?? this.createChannel(t);
      if (ch.eq.model !== t.eq.model) this.rebuildEq(ch, t);
      else ch.eq.apply(t.eq);
      ch.comp.apply(t.comp);
      if (ch.preEq !== t.comp.preEq) {
        ch.preEq = t.comp.preEq;
        wireDynamics(ch.input, ch.eq, ch.comp, ch.preEq, ch.fx.input);
      }
      ch.fx.apply(t.fx);
      const now = this.ctx.currentTime;
      ch.fader.gain.setTargetAtTime(dbToGain(t.volumeDb), now, 0.01);
      ch.pan.pan.setTargetAtTime(t.pan, now, 0.01);
      const audible = isAudible(p, t) ? 1 : 0;
      ch.mute.gain.setTargetAtTime(audible, now, 0.005);
      ch.preTap.gain.setTargetAtTime(audible, now, 0.005);
      ch.fx.setTempo(p.bpm);
      ch.sends.apply(t.sends);
    }
    // Clip-Gain live nachziehen (Fades gelten ab dem nächsten Start)
    const t0 = this.ctx.currentTime;
    for (const v of this.sources) v.gain.gain.setTargetAtTime(dbToGain(clipGainDb(v.clip)), t0, 0.01);
    for (let i = 0; i < AUX_COUNT; i++) this.returns[i].apply(p.returns[i], returnActive(p.tracks, p.returns, i), p.bpm);
    this.bus.rack.setTempo(p.bpm);
    this.bus.apply(p.master, p.masterDb);
  }

  private createChannel(t: Track): Channel {
    const input = this.ctx.createGain();
    const eq = new EqChain(this.ctx, t.eq);
    const comp = new CompChain(this.ctx, t.comp);
    const fader = this.ctx.createGain();
    const mute = this.ctx.createGain();
    const pan = this.ctx.createStereoPanner();
    const meter = this.makeAnalyser();
    const fx = new FxRack(this.ctx, t.fx);
    const preEq = t.comp.preEq;
    wireDynamics(input, eq, comp, preEq, fx.input);
    fx.output.connect(fader);
    fader.connect(mute).connect(pan).connect(this.bus.input);
    mute.connect(meter);
    const preTap = this.ctx.createGain();
    fx.output.connect(preTap);
    const sends = new ChannelSends(this.ctx, preTap, pan, this.returns.map((r) => r.input));
    const ch: Channel = { input, eq, comp, preEq, fx, fader, mute, pan, meter, preTap, sends };
    this.channels.set(t.id, ch);
    return ch;
  }

  /** Anderes EQ-Modell gewählt: Kette mit den neuen Bändern einsetzen. */
  private rebuildEq(ch: Channel, t: Track): void {
    ch.eq.disconnect();
    ch.eq = new EqChain(this.ctx, t.eq);
    wireDynamics(ch.input, ch.eq, ch.comp, ch.preEq, ch.fx.input);
  }

  /** Aktuelle (hörbare) Wiedergabeposition in Sekunden. */
  position(): number {
    if (!this._playing) return this.startPos;
    return positionAt(this.segments, this.ctx.currentTime - this.outputLatency);
  }

  get looping(): boolean {
    return this._playing && this.loop !== null;
  }

  /**
   * Startet die Wiedergabe ab `from`. Mit `loop` wird der Bereich nahtlos wiederholt: Jeder
   * Durchlauf ist ein eigenes Segment, das kurz vor seinem Einsatz sample-genau geplant wird.
   */
  play(p: Project, from: number, loop: Range | null = null): void {
    this.stopSources();
    this.stopScheduler();
    this.sync(p);
    const t0 = this.ctx.currentTime + 0.06;
    this.project = p;
    this.loop = loop && from < loop.end ? loop : null;
    const first = firstSegment(from, t0, this.loop);
    this.segments = [first];
    this.clicked.clear();
    this.startCtxTime = t0;
    this.startPos = from;
    this._playing = true;
    this.metronomeOn = p.metronome;
    this.scheduleSegment(first);
    this.pump();
    this.scheduler = window.setInterval(() => this.pump(), 25);
  }

  /** Plant den nächsten Loop-Durchlauf und anstehende Metronom-Klicks. */
  private pump(): void {
    const now = this.ctx.currentTime;
    if (this.loop) {
      let last = this.segments[this.segments.length - 1];
      while (last.at + (last.to - last.from) < now + LOOP_LOOKAHEAD) {
        last = nextSegment(last, this.loop);
        this.segments.push(last);
        this.scheduleSegment(last);
      }
      // Alte Durchläufe vergessen (der aktuelle und die geplanten bleiben)
      while (this.segments.length > 3 && this.segments[1].at + (this.segments[1].to - this.segments[1].from) < now - 1) {
        this.clicked.delete(this.segments.shift()!);
      }
      this.sources = this.sources.filter((s) => s.end > now - 1);
    }
    if (this.metronomeOn && this.project) this.scheduleClicks(this.project, now + CLICK_LOOKAHEAD);
  }

  private scheduleSegment(seg: Segment): void {
    if (!this.project) return;
    for (const track of this.project.tracks) this.scheduleTrack(track, seg);
  }

  private scheduleTrack(track: Track, seg: Segment): void {
    const ch = this.channels.get(track.id);
    if (!ch) return;
    const fades = trackFades(track.clips);
    for (const c of track.clips) {
      const buf = this.buffers.get(c.bufferId);
      const end = Math.min(c.start + c.duration, seg.to);
      if (!buf || end <= seg.from || c.start >= seg.to) continue;
      const skip = Math.max(0, seg.from - c.start);
      const when = seg.at + Math.max(0, c.start - seg.from);
      const dur = end - Math.max(c.start, seg.from);
      const src = this.ctx.createBufferSource();
      src.buffer = buf;
      const voice = clipVoice(this.ctx, ch.input, fades.get(c.id)!, c.duration, clipGainDb(c), when, skip, dur);
      src.connect(voice.input);
      src.start(when, c.offset + skip, dur);
      this.sources.push({ src, end: when + dur, clip: c, gain: voice.gain });
    }
  }

  stop(): void {
    if (this._playing) this.startPos = this.position();
    this.stopSources();
    this.stopScheduler();
    this._playing = false;
    this.loop = null;
    this.segments = [];
    this.clicked.clear();
  }

  seek(pos: number): void {
    this.startPos = Math.max(0, pos);
  }

  private stopScheduler(): void {
    if (this.scheduler !== null) clearInterval(this.scheduler);
    this.scheduler = null;
  }

  private stopSources(): void {
    for (const { src, gain } of this.sources) {
      try {
        src.stop();
      } catch {
        /* schon gestoppt */
      }
      src.disconnect();
      gain.disconnect();
    }
    this.sources = [];
  }

  // ---------- Metronom ----------

  /** Metronom live an/aus schalten, während die Wiedergabe läuft. */
  setMetronome(p: Project): void {
    this.metronomeOn = p.metronome;
    if (!this._playing) return;
    if (p.metronome) {
      // Nur Klicks ab jetzt planen, nichts nachholen
      const now = this.ctx.currentTime;
      for (const seg of this.segments) {
        const pos = Math.min(seg.to, seg.from + Math.max(0, now - seg.at));
        this.clicked.set(seg, Math.max(0, firstBeatIndex(pos, p.bpm) - firstBeatIndex(seg.from, p.bpm)));
      }
      this.pump();
    }
  }

  private scheduleClicks(p: Project, horizon: number): void {
    const beat = 60 / p.bpm;
    for (const seg of this.segments) {
      if (seg.at > horizon) break;
      // Nur Schläge bis zum Horizont, damit ein offenes Segment (ohne Loop) endlich bleibt
      const to = Math.min(seg.to, seg.from + (horizon - seg.at));
      const first = firstBeatIndex(seg.from, p.bpm);
      let done = this.clicked.get(seg) ?? 0;
      for (let i = first + done; i * beat < to - 1e-9; i = first + ++done) {
        const when = seg.at + (i * beat - seg.from);
        if (when >= this.ctx.currentTime - 0.01) this.click(when, beatInBar(i, p.beatsPerBar) === 0);
      }
      this.clicked.set(seg, done);
    }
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

  /**
   * Startet Aufnahme + Wiedergabe. preRoll Takte Vorlauf (Vorzähler bzw. Punch-Vorlauf),
   * countIn klickt diesen Vorlauf ein, wenn das Metronom aus ist.
   */
  async startRecording(p: Project, from: number, preRollBars: number, countIn: boolean): Promise<void> {
    await this.openMic();
    this.recChunks = [];
    this.recFirstTime = 0;
    this._recording = true;
    this.recorder!.port.postMessage('start');
    const beat = 60 / p.bpm;
    const pre = beat * p.beatsPerBar * preRollBars;
    this.play(p, from - pre);
    if (countIn && !p.metronome) {
      for (let i = 0; i < p.beatsPerBar * preRollBars; i++) this.click(this.startCtxTime + i * beat, i % p.beatsPerBar === 0);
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
    const samples = concatChunks(this.recChunks);
    this.recChunks = [];
    if (samples.length === 0) return null;
    const buffer = new AudioBuffer({ length: samples.length, numberOfChannels: 1, sampleRate: this.ctx.sampleRate });
    buffer.copyToChannel(samples, 0);
    const start = takeStart(pos0, t0, this.recFirstTime, latencyMs);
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
    const all = concatChunks(this.recChunks);
    this.recChunks = [];
    return detectLatency(all, this.ctx.sampleRate, this.recFirstTime, times, interval);
  }
}
