// Audio-Engine: Kanalzüge, Wiedergabe, Metronom und Aufnahme auf Basis der Web Audio API.
import { AUX_COUNT, createReturns, returnActive, sendLive } from '../auxsend';
import { createMaster } from '../master';
import { AUTO_PARAMS, type AutoParam, SEND_PARAMS, audibleStatic, audioValue, autoOn, isSendParam, staticValue, valueAt } from '../automation';
import { clipGainDb, trackFades } from '../fades';
import { replaceRange } from '../clips';
import { type Clip, type Project, type Track, dbToGain, isBus, nestDepth, outputOf } from '../model';
import { type AutoTargets, holdParam, scheduleLane } from './automation';
import { clipVoice } from './clipgain';
import { ChannelSends, ReturnChain } from './auxbus';
import { ChannelStrip } from './strip';
import { type BufferSize, DropoutWatch, type PlaybackStats, latencyHintFor, loadBufferSize, readUnderruns } from './buffer';
import { FxRack } from './fxrack';
import { Insert, MasterChain, StereoMatrix, loadMasterDsp } from './masterchain';
import { TrackPanner, channelInput } from './panner';
import { masterLatency, planPdc } from './pdc';
import { calibrateShaperLatency } from '../fx/shaper';
import { Ticker } from './ticker';
import { type BounceOptions, type BounceResult, renderMix, renderTrack } from './export';
import { type MonitorMode, inputLive, loadMonitorMode, recordWindow, saveMonitorMode } from '../monitoring';
import { METER_FFT, hasSignal } from './meter';
import { beatInBar, concatChunks, detectLatency, firstBeatIndex, takeStart } from './dsp';
import { type Range, type Segment, firstSegment, nextSegment, positionAt } from '../timeline';
import { unplug } from './unplug';

/** So lange Stille, bis der Audio-Kontext schlafen geht (ms) */
export const SLEEP_MS = 30_000;

/** So weit im Voraus (s) wird der nächste Loop-Durchlauf geplant. */
const LOOP_LOOKAHEAD = 1;
/**
 * So weit im Voraus (s) plant das Metronom seine Klicks. Großzügig, damit ein Ruckler der
 * Oberfläche keinen Klick verschluckt; Stop und Metronom-Aus sagen geplante Klicks wieder ab.
 */
const CLICK_LOOKAHEAD = 0.3;
/**
 * So weit im Voraus (s) werden Clips geplant. Früher legte play() für jeden Clip der Session sofort
 * Quelle und Hüllkurve an: bei großen Sessions Hunderte Knoten auf einmal (Ruckler beim Start,
 * Speicher). Jetzt nur, was in den nächsten Sekunden beginnt; den Rest plant der Takt nach.
 */
const CLIP_LOOKAHEAD = 2;
/** Takt des Schedulers (ms) */
const TICK_MS = 25;
/** So lange wartet stopRecording höchstens auf den Recorder (ms), z. B. bei angehaltenem Kontext */
const REC_STOP_TIMEOUT = 1500;

interface Channel {
  input: GainNode;
  /** Clips der Spur: steckt im Eingang; beim Mithören (Auto Input) zu */
  play: GainNode;
  /** EQ und Kompressor in einem Worklet */
  strip: ChannelStrip;
  /** Insert-Effekte hinter EQ/Kompressor, vor dem Fader */
  fx: FxRack;
  /** Laufzeitausgleich (PDC) zwischen FX-Rack und Fader, erst angelegt, wenn die Spur einen braucht */
  pdc: DelayNode | null;
  /** Aktueller Ausgleich in Samples */
  pdcFrames: number;
  /** Mute-Automation: eigenes Glied vor Fader und PRE-Abgriff, damit auch PRE-Sends stumm werden */
  amute: GainNode;
  fader: GainNode;
  mute: GainNode;
  /** Panorama (Mono-Spur) bzw. Balance (Stereo-Spur) */
  pan: TrackPanner;
  /** Stereo-Spur: Eingang und Kette rechnen zweikanalig */
  stereo: boolean;
  /** Pegelanzeige hinter dem Fader: ein Meter (mono) oder links/rechts (stereo) */
  meters: AnalyserNode[];
  /** Abgriff vor dem Fader für PRE-Sends; folgt Mute/Solo, damit ein stummer Kanal nichts schickt */
  preTap: GainNode;
  sends: ChannelSends;
  /** Automatisierbare Parameter: Fader, Pan, Mute-Glied, Send-Pegel */
  auto: AutoTargets;
  /** Parameter, die gerade ein Regler schreibt (TOUCH/LATCH/WRITE): Automation pausiert */
  held: Set<AutoParam>;
  /** Stand der geplanten Linie je Parameter, undefined = nicht geplant */
  sig: Partial<Record<AutoParam, string>>;
  /** Stand der Clips (Lage, Fades), mit dem die laufende Wiedergabe geplant wurde */
  clipSig: string;
  /** Wohin der Kanal ausgibt: Routing-Ordner (ID) oder null = Summe */
  out: string | null;
  /** Knoten, an dem der Ausgang gerade steckt */
  outNode: AudioNode;
}

/** Eine geplante Clip-Wiedergabe */
interface Voice {
  src: AudioBufferSourceNode;
  /** Kontextzeit, zu der die Quelle endet */
  end: number;
  clipId: string;
  trackId: string;
  /** Clip-Gain, live nachziehbar */
  gain: GainNode;
  /** Kurze Einblende, wenn die Quelle mitten in der Wiedergabe neu angesetzt wurde */
  blend: GainNode | null;
}

/** Überblendzeit (s), wenn Clips einer Spur während der Wiedergabe neu angesetzt werden */
const REPLAN_BLEND = 0.012;
/** So weit im Voraus (s) setzt ein Neuplanen ein (Zeit zum Aufbauen der Knoten) */
const REPLAN_LEAD = 0.03;
/** Höchster Laufzeitausgleich je Spur (s) */
const PDC_MAX = 0.2;
/** So lange gleitet der Ausgleich, wenn er sich während der Wiedergabe ändert (s) */
const PDC_GLIDE = 0.25;

/** Was an den Clips einer Spur die geplante Wiedergabe bestimmt (Clip-Gain zieht live nach) */
function clipSignature(t: Track, has: (id: string) => boolean): string {
  return t.clips
    .map((c) => [c.id, c.bufferId, has(c.bufferId), c.start, c.offset, c.duration, c.fadeIn, c.fadeOut, c.fadeInShape, c.fadeOutShape].join('|'))
    .sort()
    .join(';');
}

/** Loop-Aufnahme: welche Spur in welchem Bereich aufnimmt */
export interface LoopRecord {
  trackId: string;
  range: Range;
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
  private masterTaps: [AnalyserNode, AnalyserNode];
  /** MONO-Abhörschalter: nur Lautsprecher, nicht Meter oder Export */
  private monoCheck: Insert;
  private _mono = false;
  /** AUX-Returns A und B, münden vor dem Bus-Kompressor in die Summe */
  readonly returns: ReturnChain[];
  private returnMeters: AnalyserNode[];
  readonly inputMeter: AnalyserNode;
  readonly buffers = new Map<string, AudioBuffer>();

  private channels = new Map<string, Channel>();
  private sources: Voice[] = [];
  private startCtxTime = 0;
  private startPos = 0;
  private _playing = false;
  /** Laufzeit aller Kanalzüge plus Master (s): um so viel später ist alles zu hören */
  private chainLatency = 0;

  // Wiedergabe in Segmenten: ohne Loop eins (bis Stop), mit Loop je Durchlauf eins
  private segments: Segment[] = [];
  private loop: Range | null = null;
  private project: Project | null = null;
  private ticker = new Ticker();
  /** Geplante Metronom-Klicks, die noch nicht erklungen sind (Stop / Metronom-Aus sagt sie ab) */
  private pendingClicks: { osc: OscillatorNode; when: number }[] = [];

  /**
   * Wird gerufen, wenn Wiedergabe oder Aufnahme von außen abbrechen: Der Audio-Kontext hält an
   * (Anruf, App im Hintergrund, Audiogerät weg) oder der Eingang verschwindet (USB-Interface
   * abgezogen, Mikrofonrecht entzogen). Die App stoppt dann sauber und behält den Take.
   */
  onInterrupt: ((reason: string) => void) | null = null;
  /** Neue Blöcke der laufenden Aufnahme (je Kanal), für die Sicherung während der Aufnahme */
  onRecData: ((data: Float32Array[]) => void) | null = null;
  /** Neue Aussetzer (Puffer leergelaufen) während Wiedergabe oder Aufnahme; total = seit Start */
  onDropout: ((total: number) => void) | null = null;
  /** Zählt Aussetzer ab dem letzten Start (playbackStats, wo der Browser es kann) */
  readonly dropouts: DropoutWatch;
  /** Puffergröße, mit der der Kontext angelegt wurde */
  readonly bufferSize: BufferSize;
  private dropoutCheck = 0;

  // Metronom
  private clickGain: GainNode;
  private metronomeOn = false;
  /** Pro Segment (Index in segments) die bereits geplanten Klicks */
  private clicked = new Map<Segment, number>();
  /** Pro Segment die Clips (IDs), die schon eine Quelle haben */
  private planned = new Map<Segment, Set<string>>();

  // Aufnahme
  private micStream: MediaStream | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private recorder: AudioWorkletNode | null = null;
  private workletLoaded = false;
  /** Je Kanal die Blöcke der laufenden Aufnahme */
  private recChunks: Float32Array[][] = [];
  /** Gewünschte Kanalzahl, mit der das Mikrofon geöffnet wurde (Stereo-Spur scharf = 2) */
  private micWant: 1 | 2 = 1;
  /** Kanäle, die tatsächlich aufgenommen werden (Eingang liefert vielleicht nur mono) */
  private recChannels: 1 | 2 = 1;
  /** Eingangsmeter links/rechts für Stereo-Aufnahmen */
  private inputLR: AnalyserNode[] = [];
  private inputSplit: ChannelSplitterNode | null = null;
  private recFirstTime = 0;
  private recDone: (() => void) | null = null;
  private _recording = false;

  // Mithören über den Kanalzug der scharfen Spur
  private _monitorMode: MonitorMode = loadMonitorMode();
  /** Eingang → Kanalzug der scharfen Spur (auf, wenn die Spur den Eingang hört) */
  private monitorGate: GainNode | null = null;
  /** Kanalzug, an dem das Mithören gerade steckt */
  private monitorCh: Channel | null = null;
  /** Aufnahmebereich für Auto Input (null ohne Aufnahme) */
  protected recWindow: Range | null = null;

  /**
   * opts (nur für die native Desktop-Engine, audio/native/): sampleRate = Rate des Audiogeräts,
   * damit Aufnahmen und Import gleich in dieser Rate vorliegen; underruns = eigener Aussetzer-Zähler.
   */
  constructor(opts: { sampleRate?: number; underruns?: () => PlaybackStats | null } = {}) {
    // Puffergröße aus dem Session-Menü (wirkt nach Neuladen, siehe buffer.ts)
    this.bufferSize = loadBufferSize();
    this.ctx = new AudioContext({ latencyHint: latencyHintFor(this.bufferSize), ...(opts.sampleRate ? { sampleRate: opts.sampleRate } : {}) });
    this.dropouts = new DropoutWatch(opts.underruns ?? (() => readUnderruns(this.ctx)));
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
    this.masterTaps = [l, r];
    this.returns = createReturns().map((ret) => new ReturnChain(this.ctx, ret, false, 120));
    this.returnMeters = this.returns.map((ret) => {
      const m = this.makeAnalyser();
      ret.output.connect(this.bus.input);
      ret.output.connect(m);
      return m;
    });
    this.inputMeter = this.makeAnalyser();
    this.inputLR = [this.makeAnalyser(), this.makeAnalyser()];
    this.clickGain = this.ctx.createGain();
    this.clickGain.gain.value = 0.5;
    this.clickGain.connect(this.ctx.destination);
    // Hält der Kontext an, während etwas läuft, die App benachrichtigen (sonst stünde der Transport
    // auf "läuft", während nichts mehr zu hören ist, und eine Aufnahme bekäme eine Lücke)
    this.ctx.addEventListener('statechange', () => {
      if (this.ctx.state !== 'running' && (this._playing || this._recording)) this.onInterrupt?.('Audio wurde vom System unterbrochen');
    });
    setInterval(() => this.sleepCheck(), 5000);
  }

  /** Zuletzt etwas los (Wiedergabe, Aufnahme, offener Eingang, Signal am Ausgang), performance.now() */
  private busyAt = performance.now();

  /**
   * Akku sparen: Nach SLEEP_MS ohne Wiedergabe, Aufnahme, offenen Eingang und ohne Signal am
   * Master hält der Audio-Kontext an. Die Kanalzüge (Worklets) rechnen sonst auch in Ruhe weiter.
   * Play, Aufnahme, Scharfschalten, Import und Messen wecken ihn über resume() wieder.
   */
  private sleepCheck(): void {
    if (this.ctx.state !== 'running') return;
    const now = performance.now();
    if (this.playing || this.recording || this.micOpen || this.measuring || hasSignal(this.masterTaps[0]) || hasSignal(this.masterTaps[1])) {
      this.busyAt = now;
      return;
    }
    if (now - this.busyAt >= SLEEP_MS) void this.ctx.suspend();
  }

  /** Meter hinter dem Limiter, links/rechts */
  get masterMeters(): readonly [AnalyserNode, AnalyserNode] {
    return this.masterTaps;
  }

  /**
   * Fester Latenzausgleich (ms) der Engine statt des Projektwerts, null = Projektwert bzw.
   * Schätzung. Die native Engine kennt ihre Latenz vom Treiber.
   */
  latencyOverrideMs(): number | null {
    return null;
  }

  private makeAnalyser(): AnalyserNode {
    const a = this.ctx.createAnalyser();
    // Langes Fenster, damit readPeak (audio/meter.ts) auch bei niedriger Bildrate keine Spitze verpasst
    a.fftSize = METER_FFT;
    a.smoothingTimeConstant = 0;
    return a;
  }

  /** Lädt Bus-Kompressor und Limiter (AudioWorklet). Bis dahin sind beide durchgeschaltet. */
  async loadMasterDsp(): Promise<void> {
    // Laufzeit des Oversampling-Shapers im laufenden Browser messen (Laufzeitausgleich, TUBE-dry-Weg)
    await calibrateShaperLatency();
    if (await loadMasterDsp(this.ctx)) {
      this.bus.attachDsp();
      this.attachLoudness();
    }
  }

  // ---------- Lautheitsmessung (Mastering-Konsole) ----------

  /** Fertige 100-ms-Messblöcke hinter dem Limiter (out) und am Eingang der Master-Sektion (in) */
  protected loud: { out: number[]; in: number[] } = { out: [], in: [] };
  private loudNodes: AudioWorkletNode[] = [];

  private attachLoudness(): void {
    const sink = this.ctx.createGain();
    sink.gain.value = 0;
    sink.connect(this.ctx.destination);
    for (const [src, key] of [[this.bus.output, 'out'], [this.bus.input, 'in']] as const) {
      const n = new AudioWorkletNode(this.ctx, 'loudness', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCount: 2,
        channelCountMode: 'explicit',
        channelInterpretation: 'speakers',
      });
      n.port.onmessage = (e: MessageEvent<Float64Array>) => {
        const q = this.loud[key];
        for (const v of e.data) q.push(v);
        // Nicht abgeholt (Konsole zu, Transport steht): nur die letzten 10 s behalten
        if (q.length > 600) q.splice(0, q.length - 600);
      };
      src.connect(n).connect(sink);
      if (this._playing) n.port.postMessage('run');
      this.loudNodes.push(n);
    }
  }

  /** Lautheit nur bei laufendem Transport messen (App.tickLoudness wertet sonst nichts aus) */
  private loudnessRunning(on: boolean): void {
    for (const n of this.loudNodes) n.port.postMessage(on ? 'run' : 'pause');
  }

  /** Neue Messblöcke abholen (je LOUD_FIELDS Werte) */
  takeLoudness(): { out: number[]; in: number[] } {
    const l = this.loud;
    this.loud = { out: [], in: [] };
    return l;
  }

  /** VERGLEICH: Master umgehen, unbearbeitetes Signal um gainDb angepasst */
  setCompare(on: boolean, gainDb: number): void {
    this.bus.setCompare(on, gainDb);
  }

  private scopeBuf: Float32Array<ArrayBuffer> | null = null;

  /** Letzte Samples hinter dem Limiter (Mitte, für die Spektrum-Anzeige). false = nichts da */
  readScope(out: Float32Array): boolean {
    const [l, r] = this.masterTaps;
    if (!this.scopeBuf || this.scopeBuf.length !== l.fftSize) this.scopeBuf = new Float32Array(l.fftSize);
    const b = this.scopeBuf;
    const n = Math.min(out.length, b.length);
    l.getFloatTimeDomainData(b);
    for (let i = 0; i < n; i++) out[i] = b[b.length - n + i] * 0.5;
    r.getFloatTimeDomainData(b);
    for (let i = 0; i < n; i++) out[i] += b[b.length - n + i] * 0.5;
    return true;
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
    return this._recording || this.noteRec;
  }

  /**
   * Taste live an ein Instrument, das die Engine selbst spielt (VST3/CLAP in der Desktop-App).
   * false: hier nicht, der LivePlayer spielt es (eingebauter Synth/Sampler).
   */
  liveNote(t: Track, pitch: number, vel: number): boolean {
    void t;
    void pitch;
    void vel;
    return false;
  }

  /** Notenaufnahme (Instrument-Spur): Transport läuft wie bei einer Aufnahme, ohne Mikrofon */
  protected noteRec = false;

  get noteRecording(): boolean {
    return this.noteRec;
  }

  /** Notenaufnahme starten: Vorlauf und Vorzähler wie bei der Audioaufnahme, aber ohne Eingang */
  startNoteRecording(p: Project, from: number, preRollBars: number, countIn: boolean, loop: Range | null): void {
    this.noteRec = true;
    const beat = 60 / p.bpm;
    const pre = beat * p.beatsPerBar * preRollBars;
    this.play(p, from - pre, loop);
    if (countIn && !p.metronome) {
      for (let i = 0; i < p.beatsPerBar * preRollBars; i++) this.click(this.startCtxTime + i * beat + this.chainLatency, i % p.beatsPerBar === 0);
    }
  }

  stopNoteRecording(): void {
    this.noteRec = false;
    this.stop();
  }

  async resume(): Promise<void> {
    this.busyAt = performance.now();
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

  /** Meter einer Spur: eins bei Mono-Spuren, links und rechts bei Stereo-Spuren. */
  metersFor(trackId: string): AnalyserNode[] | undefined {
    return this.channels.get(trackId)?.meters;
  }

  /** Eingangsmeter für eine scharfe Spur: links/rechts, wenn stereo aufgenommen wird. */
  inputMeters(): AnalyserNode[] {
    return this.recChannels === 2 ? this.inputLR : [this.inputMeter];
  }

  /** Pegelreduktion des Kanal-Kompressors in dB (positiv). */
  gainReduction(trackId: string): number {
    return this.channels.get(trackId)?.strip.reduction ?? 0;
  }

  /**
   * Pegelreduktion (dB) eines Dynamik-Moduls im FX-Rack. host = Spur-ID, 'master' oder 'aux:<i>'
   * (wie FxPanel.open).
   */
  /** Warum ein Plugin-Modul nicht lädt (nur Desktop-App); undefined = alles gut */
  pluginError(host: string, unitId: string): string | undefined {
    void host;
    void unitId;
    return undefined;
  }

  /** Gerechnet werden Plugins nur in der Desktop-App */
  get hostsPlugins(): boolean {
    return false;
  }

  /** Vor dem Speichern: aktuelle Zustände der Plugins ins Projekt schreiben (nur Desktop-App) */
  async flushPluginStates(p: Project): Promise<void> {
    void p;
  }

  /**
   * Bounce to Disk: ganzer Mix offline (Web Audio). Die Desktop-App rechnet in der nativen Engine,
   * mit Plugins. onProgress: Fortschritt 0 … 1, wenn bekannt.
   */
  renderMix(p: Project, onProgress?: (f: number) => void): Promise<AudioBuffer> {
    void onProgress;
    return renderMix(p, this.buffers, this.ctx.sampleRate);
  }

  /** Bounce in Place einer Spur (siehe renderMix) */
  renderTrack(p: Project, t: Track, opts: BounceOptions, onProgress?: (f: number) => void): Promise<BounceResult | null> {
    void onProgress;
    return renderTrack(p, t, this.buffers, this.ctx.sampleRate, opts);
  }

  /** Ein Plugin wurde in seinem Editor verstellt (Speichern anstoßen) */
  onPluginsDirty: (() => void) | null = null;

  private rackOf(host: string): FxRack | undefined {
    if (host === 'master') return this.bus.rack;
    if (host.startsWith('aux:')) return this.returns[Number(host.slice(4))]?.rack;
    return this.channels.get(host)?.fx;
  }

  fxReduction(host: string, unitId: string): number {
    return this.rackOf(host)?.reduction(unitId) ?? 0;
  }

  /** Frisch gelerntes Rauschbild eines DENOISER-Moduls (dB je Band), einmal abholbar */
  fxLearned(host: string, unitId: string): number[] | null {
    return this.rackOf(host)?.learned(unitId) ?? null;
  }

  returnMeter(index: number): AnalyserNode | undefined {
    return this.returnMeters[index];
  }

  /** Wie viele FX-Module der Spur gerade rechnen (überbrückte zählen nicht). */
  activeFx(trackId: string): number {
    return this.channels.get(trackId)?.fx.activeCount ?? 0;
  }

  /**
   * Eingang des Kanalzugs einer Spur fürs Vorhören (Piano Roll): klingt mit EQ, FX und Fader der
   * Spur. null = nicht über diese Engine (Desktop: Web Audio steht dort still).
   */
  previewInput(trackId: string): AudioNode | null {
    return this.channels.get(trackId)?.play ?? null;
  }

  /**
   * Puffer mit diesen ids haben neuen Inhalt (MIDI-Clip neu gerechnet): Während der Wiedergabe die
   * Clips der betroffenen Spuren nahtlos neu ansetzen.
   */
  refreshBuffers(ids: readonly string[]): void {
    if (!this._playing || !this.project) return;
    for (const t of this.project.tracks) {
      const ch = this.channels.get(t.id);
      if (ch && t.clips.some((c) => ids.includes(c.bufferId))) this.replanClips(t, ch);
    }
  }

  /** Gleicht die Kanalzüge mit dem Projekt ab (Lautstärke, Pan, Mute/Solo). */
  sync(p: Project): void {
    // Nach Undo oder Laden ist es ein neues Objekt: Loop-Durchläufe und Automation planen danach.
    // Auch im Stillstand merken, sonst stellte stop() den Mixer auf einen alten Stand zurück
    // (z. B. Kanalzüge längst gelöschter Spuren oder der vorigen Session).
    this.project = p;
    // Ausgeblendete Spuren sind inaktiv: kein Kanalzug, keine Wiedergabe. Einfache Ordner sind nur
    // Ordnung und haben keinen; Routing-Ordner (Bus) zuerst, damit ihre Spuren dort einstecken können,
    // äußere vor inneren (ein Routing-Ordner im Routing-Ordner steckt im äußeren).
    const active = p.tracks.filter((t) => !t.hidden && (t.kind !== 'folder' || isBus(t)));
    const rank = (t: Track) => (isBus(t) ? nestDepth(p.tracks, t) : 100);
    active.sort((a, b) => rank(a) - rank(b));
    const live = new Map(active.map((t) => [t.id, t]));
    for (const [id, ch] of this.channels) {
      const t = live.get(id);
      // Mono/Stereo umgeschaltet: Kanalzug neu aufbauen (Eingang und Pan-Stufe ändern sich)
      if (!t || t.stereo !== ch.stereo) {
        this.disposeChannel(ch);
        this.channels.delete(id);
        this.stopTrackSources(id);
      }
    }
    for (const t of live.values()) {
      const ch = this.channels.get(t.id) ?? this.createChannel(t);
      this.route(ch, outputOf(p, t));
      ch.strip.apply(t.eq, t.comp);
      ch.fx.apply(t.fx);
      const now = this.ctx.currentTime;
      for (const param of AUTO_PARAMS) this.syncParam(ch, t, param, now);
      // Mute der Spur und Solo; die Mute-Automation sitzt im eigenen Glied (amute)
      const audible = audibleStatic(p, t) ? 1 : 0;
      ch.mute.gain.setTargetAtTime(audible, now, 0.005);
      ch.preTap.gain.setTargetAtTime(audible, now, 0.005);
      ch.fx.setTempo(p.bpm);
      this.syncSends(ch, t);
      // Fades, Crossfades oder Lage der Clips geändert: laufende Wiedergabe der Spur neu ansetzen
      if (this._playing && clipSignature(t, (id) => this.buffers.has(id)) !== ch.clipSig) this.replanClips(t, ch);
    }
    this.syncPdc(p, [...live.values()]);
    this.syncMonitor();
    // Clip-Gain live nachziehen
    const t0 = this.ctx.currentTime;
    const gains = new Map<string, number>();
    for (const t of p.tracks) for (const c of t.clips) gains.set(c.id, clipGainDb(c));
    for (const v of this.sources) {
      const db = gains.get(v.clipId);
      if (db !== undefined) v.gain.gain.setTargetAtTime(dbToGain(db), t0, 0.01);
    }
    this.syncReturns(p);
    this.bus.rack.setTempo(p.bpm);
    this.bus.apply(p.master, p.masterDb);
  }

  /**
   * Laufzeitausgleich: Spuren ohne (bzw. mit weniger) Verzögerung im Rack warten so lange, bis alle
   * gleichzeitig an der Summe ankommen. Ändert er sich während der Wiedergabe, gleitet er kurz,
   * statt zu springen (ein Sprung knackt).
   */
  private syncPdc(p: Project, active: Track[]): void {
    const plan = planPdc(p, active);
    const sr = this.ctx.sampleRate;
    const now = this.ctx.currentTime;
    for (const [id, ch] of this.channels) {
      const frames = Math.min(plan.delays.get(id) ?? 0, Math.floor(PDC_MAX * sr));
      if (frames === ch.pdcFrames) continue;
      ch.pdcFrames = frames;
      if (!ch.pdc) {
        ch.pdc = this.ctx.createDelay(PDC_MAX);
        unplug(ch.fx.output, ch.amute, 'PDC');
        ch.fx.output.connect(ch.pdc).connect(ch.amute);
      }
      const d = ch.pdc.delayTime;
      d.cancelScheduledValues(now);
      if (this._playing) {
        d.setValueAtTime(d.value, now);
        d.linearRampToValueAtTime(frames / sr, now + PDC_GLIDE);
      } else d.setValueAtTime(frames / sr, now);
    }
    this.chainLatency = (plan.max + masterLatency(p, sr)) / sr;
  }

  /** Laufzeit von Kanalzügen und Master (s), für Tests und Anzeige */
  get pdcLatency(): number {
    return this.chainLatency;
  }

  /**
   * Bringt einen automatisierbaren Parameter auf Stand: Läuft die Wiedergabe und wirkt die
   * Automation, wird die Linie (bei Änderung) neu geplant, sonst gilt der statische Wert bzw.
   * der Wert der Linie an der Stop-Position.
   */
  private syncParam(ch: Channel, t: Track, param: AutoParam, now: number): void {
    if (ch.held.has(param)) return;
    const target = ch.auto[param];
    const on = autoOn(t, param);
    if (this._playing && on) {
      const sig = JSON.stringify(t.auto[param]);
      if (ch.sig[param] !== sig) {
        ch.sig[param] = sig;
        this.reschedule(ch, t, param, now);
      }
      return;
    }
    if (ch.sig[param] !== undefined) {
      holdParam(target, now);
      ch.sig[param] = undefined;
    }
    // Ohne Mute-Automation bleibt das Mute-Glied offen (Mute der Spur wirkt über ch.mute)
    const v = on ? valueAt(t.auto[param], this.startPos, param, 0) : param === 'mute' ? 0 : staticValue(t, param);
    target.setTargetAtTime(audioValue(param, v), now, param === 'mute' ? 0.005 : 0.01);
  }

  /**
   * Sends auf Stand bringen. Wirkt Send-Automation (oder schreibt ein Knopf gerade), steuert sie
   * den Pegel; der Weg bleibt dann eingesteckt, solange die Linie irgendwo offen ist.
   */
  private syncSends(ch: Channel, t: Track): void {
    const level = SEND_PARAMS.map((sp) => autoOn(t, sp) || ch.held.has(sp));
    const open = SEND_PARAMS.map((sp, i) => ch.held.has(sp) || sendLive(t, i));
    ch.sends.apply(t.sends, true, { level, open });
  }

  /** Returns rechnen, wenn ein Send Signal schicken kann (auch ein gerade geschriebener). */
  private syncReturns(p: Project): void {
    for (let i = 0; i < AUX_COUNT; i++) {
      const held = [...this.channels.values()].some((ch) => ch.held.has(SEND_PARAMS[i]));
      this.returns[i].apply(p.returns[i], held || returnActive(p.tracks, p.returns, i), p.bpm);
    }
  }

  /** Linie ab jetzt für alle laufenden und geplanten Segmente neu planen. */
  private reschedule(ch: Channel, t: Track, param: AutoParam, now: number): void {
    const target = ch.auto[param];
    holdParam(target, now);
    for (const seg of this.segments) {
      if (seg.at + (seg.to - seg.from) <= now) continue;
      scheduleLane(target, t.auto[param], param, seg.at, seg.from, seg.to, now);
    }
  }

  /**
   * Ein Regler wird angefasst und schreibt Automation: die Linie pausiert, der Parameter folgt
   * dem Regler (Wert in Reglereinheiten: dB, Pan, 0/1).
   */
  holdAuto(trackId: string, param: AutoParam, value: number): void {
    const ch = this.channels.get(trackId);
    if (!ch) return;
    ch.held.add(param);
    ch.sig[param] = undefined;
    const target = ch.auto[param];
    const now = this.ctx.currentTime;
    holdParam(target, now);
    target.setTargetAtTime(audioValue(param, value), now, param === 'mute' ? 0.002 : 0.01);
    const t = this.project?.tracks.find((x) => x.id === trackId);
    if (isSendParam(param) && t && this.project) {
      this.syncSends(ch, t);
      this.syncReturns(this.project);
    }
  }

  /** Regler losgelassen: wieder der Linie folgen. */
  releaseAuto(trackId: string, param: AutoParam): void {
    const ch = this.channels.get(trackId);
    const t = this.project?.tracks.find((x) => x.id === trackId);
    if (!ch || !ch.held.delete(param) || !t) return;
    this.syncParam(ch, t, param, this.ctx.currentTime);
    if (isSendParam(param) && this.project) {
      this.syncSends(ch, t);
      this.syncReturns(this.project);
    }
  }

  /** Kanalausgang auf die Summe oder in einen Routing-Ordner stecken. */
  private route(ch: Channel, out: string | null): void {
    const node = (out !== null ? this.channels.get(out)?.input : undefined) ?? this.bus.input;
    if (node === ch.outNode) return;
    try {
      ch.pan.output.disconnect(ch.outNode);
    } catch {
      /* war nicht verbunden */
    }
    ch.pan.output.connect(node);
    ch.outNode = node;
    ch.out = node === this.bus.input ? null : out;
  }

  private createChannel(t: Track): Channel {
    const stereo = t.stereo;
    const input = channelInput(this.ctx, stereo);
    const play = this.ctx.createGain();
    play.connect(input);
    const strip = new ChannelStrip(this.ctx, t.eq, t.comp, stereo ? 2 : 1);
    const fader = this.ctx.createGain();
    const mute = this.ctx.createGain();
    const pan = new TrackPanner(this.ctx, stereo);
    const fx = new FxRack(this.ctx, t.fx);
    input.connect(strip.input);
    strip.output.connect(fx.input);
    const amute = this.ctx.createGain();
    fx.output.connect(amute).connect(fader);
    fader.connect(mute).connect(pan.input);
    pan.output.connect(this.bus.input);
    let meters: AnalyserNode[];
    if (stereo) {
      // Stereo-Spur: Meter hinter der Balance, links und rechts getrennt
      const split = this.ctx.createChannelSplitter(2);
      meters = [this.makeAnalyser(), this.makeAnalyser()];
      pan.output.connect(split);
      split.connect(meters[0], 0);
      split.connect(meters[1], 1);
    } else {
      meters = [this.makeAnalyser()];
      mute.connect(meters[0]);
    }
    const preTap = this.ctx.createGain();
    amute.connect(preTap);
    const sends = new ChannelSends(this.ctx, preTap, pan.output, this.returns.map((r) => r.input));
    const auto: AutoTargets = { volume: fader.gain, pan: pan.param, mute: amute.gain, sendA: sends.param(0), sendB: sends.param(1) };
    const ch: Channel = { input, play, strip, fx, pdc: null, pdcFrames: 0, amute, fader, mute, pan, stereo, meters, preTap, sends, auto, held: new Set(), sig: {}, clipSig: '', out: null, outNode: this.bus.input };
    this.channels.set(t.id, ch);
    return ch;
  }

  private disposeChannel(ch: Channel): void {
    ch.input.disconnect();
    ch.play.disconnect();
    ch.pdc?.disconnect();
    ch.pan.dispose();
    ch.mute.disconnect();
    ch.strip.dispose();
    ch.fx.dispose();
    ch.sends.dispose();
  }

  /** Laufende Quellen einer Spur sofort beenden (Kanalzug wird ersetzt oder die Spur inaktiv). */
  private stopTrackSources(trackId: string): void {
    this.sources = this.sources.filter((v) => {
      if (v.trackId !== trackId) return true;
      try {
        v.src.stop();
      } catch {
        /* schon gestoppt */
      }
      v.src.disconnect();
      v.gain.disconnect();
      v.blend?.disconnect();
      return false;
    });
  }

  /** Aktuelle (hörbare) Wiedergabeposition in Sekunden. */
  position(): number {
    if (!this._playing) return this.startPos;
    return positionAt(this.segments, this.ctx.currentTime - this.outputLatency - this.chainLatency);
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
    this.planned.clear();
    this.startCtxTime = t0;
    this.startPos = from;
    this._playing = true;
    this.loudnessRunning(true);
    this.dropouts.start();
    this.dropoutCheck = this.ctx.currentTime;
    this.metronomeOn = p.metronome;
    for (const t of p.tracks) {
      const ch = this.channels.get(t.id);
      if (ch) ch.clipSig = clipSignature(t, (id) => this.buffers.has(id));
    }
    this.scheduleSegment(first, false);
    // Automation ab dem ersten Segment planen (spätere Loop-Durchläufe plant scheduleSegment)
    const now = this.ctx.currentTime;
    for (const t of p.tracks) {
      const ch = this.channels.get(t.id);
      if (!ch) continue;
      ch.sig = {};
      for (const param of AUTO_PARAMS) this.syncParam(ch, t, param, now);
    }
    this.pump();
    this.syncMonitor();
    this.ticker.start(TICK_MS, () => this.pump());
  }

  /** Plant den nächsten Loop-Durchlauf und anstehende Metronom-Klicks. */
  private pump(): void {
    const now = this.ctx.currentTime;
    // Etwa einmal pro Sekunde nach Aussetzern sehen
    if (now - this.dropoutCheck > 1) {
      this.dropoutCheck = now;
      if (this.dropouts.check() > 0) this.onDropout?.(this.dropouts.total);
    }
    if (this.loop) {
      let last = this.segments[this.segments.length - 1];
      while (last.at + (last.to - last.from) < now + LOOP_LOOKAHEAD) {
        last = nextSegment(last, this.loop);
        this.segments.push(last);
        this.scheduleSegment(last);
      }
      // Alte Durchläufe vergessen (der aktuelle und die geplanten bleiben)
      while (this.segments.length > 3 && this.segments[1].at + (this.segments[1].to - this.segments[1].from) < now - 1) {
        const old = this.segments.shift()!;
        this.clicked.delete(old);
        this.planned.delete(old);
      }
    }
    this.planClips(now + CLIP_LOOKAHEAD);
    if (this.recWindow) this.syncMonitor();
    // Verklungene Quellen vergessen (sie trennen sich beim Ende selbst nicht von der Kette)
    if (this.sources.some((v) => v.end < now - 1)) {
      const keep: Voice[] = [];
      for (const v of this.sources) {
        if (v.end > now - 1) keep.push(v);
        else {
          v.src.disconnect();
          v.gain.disconnect();
          v.blend?.disconnect();
        }
      }
      this.sources = keep;
    }
    if (this.metronomeOn && this.project) this.scheduleClicks(this.project, now + CLICK_LOOKAHEAD);
  }

  /** Clips aller Spuren planen, die bis `horizon` (Kontextzeit) beginnen. */
  private planClips(horizon: number): void {
    if (!this.project) return;
    for (const seg of this.segments) {
      if (seg.at >= horizon) break;
      for (const track of this.project.tracks) {
        const ch = this.channels.get(track.id);
        if (ch && track.clips.length) this.scheduleClips(track, ch, seg, undefined, horizon);
      }
    }
  }

  private scheduleSegment(seg: Segment, auto = true): void {
    if (!this.project) return;
    for (const track of this.project.tracks) this.scheduleTrack(track, seg, auto);
  }

  private scheduleTrack(track: Track, seg: Segment, auto: boolean): void {
    const ch = this.channels.get(track.id);
    if (!ch) return;
    if (auto) {
      for (const param of AUTO_PARAMS) {
        if (ch.held.has(param) || ch.sig[param] === undefined) continue;
        scheduleLane(ch.auto[param], track.auto[param], param, seg.at, seg.from, seg.to);
      }
    }
    this.scheduleClips(track, ch, seg, undefined, this.ctx.currentTime + CLIP_LOOKAHEAD);
  }

  /**
   * Plant die Clips einer Spur für ein Segment, soweit sie vor `horizon` (Kontextzeit) beginnen und
   * noch keine Quelle haben. Mit `from` (Kontextzeit) erst ab dort, mit kurzer Einblende: so setzt
   * replanClips mitten in der Wiedergabe neu an.
   */
  private scheduleClips(track: Track, ch: Channel, seg: Segment, from: number | undefined, horizon: number): void {
    let at = seg.at, pos = seg.from;
    if (from !== undefined && from > seg.at) {
      pos = seg.from + (from - seg.at);
      at = from;
    }
    if (pos >= seg.to) return;
    let done = this.planned.get(seg);
    if (!done) this.planned.set(seg, (done = new Set()));
    let fades: ReturnType<typeof trackFades> | null = null;
    const clips = this.playClips(track);
    for (const c of clips) {
      if (done.has(c.id)) continue;
      const buf = this.buffers.get(c.bufferId);
      const end = Math.min(c.start + c.duration, seg.to);
      if (!buf || end <= pos || c.start >= seg.to) continue;
      let when = at + Math.max(0, c.start - pos);
      if (when >= horizon) continue;
      done.add(c.id);
      fades ??= trackFades(clips);
      let skip = Math.max(0, pos - c.start);
      let dur = end - Math.max(c.start, pos);
      // Takt kam zu spät (Gerät stand): nicht verspätet von vorn, sondern an der richtigen Stelle einsetzen
      const late = this.ctx.currentTime + 0.01 - when;
      if (late > 0) {
        if (late >= dur) continue;
        when += late;
        skip += late;
        dur -= late;
      }
      const src = this.ctx.createBufferSource();
      src.buffer = buf;
      const voice = clipVoice(this.ctx, ch.play, fades.get(c.id)!, c.duration, clipGainDb(c), when, skip, dur);
      // Mitten im Clip neu angesetzt: kurz einblenden, die alte Quelle blendet gleichzeitig aus
      let blend: GainNode | null = null;
      if ((from !== undefined || late > 0) && skip > 0) {
        blend = this.ctx.createGain();
        blend.gain.setValueAtTime(0, when);
        blend.gain.linearRampToValueAtTime(1, when + REPLAN_BLEND);
        blend.connect(voice.input);
      }
      src.connect(blend ?? voice.input);
      src.start(when, c.offset + skip, dur);
      this.sources.push({ src, end: when + dur, clipId: c.id, trackId: track.id, gain: voice.gain, blend });
    }
  }

  /**
   * Clips einer Spur haben sich während der Wiedergabe geändert (Fade, Crossfade, Lage): die
   * geplanten Quellen der Spur blenden kurz aus, neue mit dem aktuellen Stand setzen nahtlos ein.
   * So sind Fade-Änderungen sofort hörbar, nicht erst beim nächsten Start.
   */
  private replanClips(track: Track, ch: Channel): void {
    ch.clipSig = clipSignature(track, (id) => this.buffers.has(id));
    const at = this.ctx.currentTime + REPLAN_LEAD;
    const keep: Voice[] = [];
    for (const v of this.sources) {
      if (v.trackId !== track.id || v.end <= at) {
        keep.push(v);
        continue;
      }
      // Noch nicht begonnene Quellen einfach absagen, laufende kurz ausblenden
      v.gain.gain.cancelScheduledValues(at);
      v.gain.gain.setValueAtTime(v.gain.gain.value, at);
      v.gain.gain.linearRampToValueAtTime(0, at + REPLAN_BLEND);
      try {
        v.src.stop(at + REPLAN_BLEND);
      } catch {
        /* schon gestoppt */
      }
      const old = v;
      v.src.onended = () => {
        old.src.disconnect();
        old.gain.disconnect();
        old.blend?.disconnect();
      };
    }
    this.sources = keep;
    const ids = new Set(this.playClips(track).map((c) => c.id));
    for (const v of keep) if (v.trackId === track.id) ids.delete(v.clipId);
    const horizon = this.ctx.currentTime + CLIP_LOOKAHEAD;
    for (const seg of this.segments) {
      // Abgesagte Clips der Spur dürfen neu geplant werden (verklungene bleiben erledigt)
      const done = this.planned.get(seg);
      if (done) for (const id of ids) done.delete(id);
      if (seg.at + (seg.to - seg.from) <= at) continue;
      this.scheduleClips(track, ch, seg, at, horizon);
    }
  }

  stop(): void {
    if (this._playing) this.startPos = this.position();
    this.stopSources();
    this.stopScheduler();
    if (this._playing) this.loudnessRunning(false);
    this._playing = false;
    this.loop = null;
    this.segments = [];
    this.clicked.clear();
    this.planned.clear();
    // Geplante Automation verwerfen, Regler wieder auf ihre Werte an der Stop-Position
    const now = this.ctx.currentTime;
    for (const ch of this.channels.values()) {
      for (const param of AUTO_PARAMS) if (ch.sig[param] !== undefined || ch.held.has(param)) holdParam(ch.auto[param], now);
      ch.sig = {};
      ch.held.clear();
    }
    if (this.project) this.sync(this.project);
  }

  seek(pos: number): void {
    this.startPos = Math.max(0, pos);
  }

  private stopScheduler(): void {
    this.ticker.stop();
    this.cancelClicks();
  }

  /** Geplante Metronom-Klicks absagen, die noch nicht begonnen haben. */
  private cancelClicks(): void {
    const now = this.ctx.currentTime;
    for (const c of this.pendingClicks) {
      if (c.when <= now) continue;
      try {
        c.osc.stop();
      } catch {
        /* schon gestoppt */
      }
    }
    this.pendingClicks = [];
  }

  private stopSources(): void {
    for (const { src, gain, blend } of this.sources) {
      try {
        src.stop();
      } catch {
        /* schon gestoppt */
      }
      src.disconnect();
      gain.disconnect();
      blend?.disconnect();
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
    } else this.cancelClicks();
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
        // Das Metronom läuft am Master vorbei: um die Laufzeit der Kanalzüge verzögern, damit es
        // genau mit der Musik kommt
        if (when >= this.ctx.currentTime - 0.01) {
          const at = when + this.chainLatency;
          this.pendingClicks.push({ osc: this.click(at, beatInBar(i, p.beatsPerBar) === 0), when: at });
        }
      }
      this.clicked.set(seg, done);
    }
    const now = this.ctx.currentTime;
    if (this.pendingClicks.length > 32) this.pendingClicks = this.pendingClicks.filter((c) => c.when > now);
  }

  /** Kurzer Klick, wie ein klassisches Studio-Metronom (Bar-Eins höher). */
  click(when: number, accent: boolean, dest: AudioNode = this.clickGain): OscillatorNode {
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
    return osc;
  }

  // ---------- Mithören ----------

  get monitorMode(): MonitorMode {
    return this._monitorMode;
  }

  /** Mithören umstellen (gilt für dieses Gerät, wird gespeichert) */
  set monitorMode(m: MonitorMode) {
    this._monitorMode = m;
    saveMonitorMode(m);
    this.syncMonitor();
  }

  /** Hört die scharfe Spur gerade ihren Eingang (Modus, Transport, Punch-Bereich)? */
  monitorLive(): boolean {
    const armed = this.project?.tracks.find((t) => t.armed && !t.hidden && !t.instrument);
    return !!armed && this.micOpen && !this.measuring && inputLive(this._monitorMode, this.playing, this.position(), this.recording ? this.recWindow : null);
  }

  /**
   * Browser: Eingang in den Kanalzug der scharfen Spur stecken (vor EQ/Kompressor), Clips der Spur
   * zu, solange sie den Eingang hört. Umgeschaltet wird über 5 ms; beim Abspielen im Takt des
   * Schedulers (25 ms), genauer braucht es das hier nicht: die Browser-Latenz ist viel größer.
   */
  protected syncMonitor(): void {
    const gate = this.monitorGate;
    const armed = this.project?.tracks.find((t) => t.armed && !t.hidden && !t.instrument);
    const ch = armed ? (this.channels.get(armed.id) ?? null) : null;
    const now = this.ctx.currentTime;
    if (gate && ch !== this.monitorCh) {
      if (this.monitorCh) {
        try {
          gate.disconnect(this.monitorCh.input);
        } catch {
          /* war nicht verbunden */
        }
        this.monitorCh.play.gain.setTargetAtTime(1, now, 0.005);
      }
      if (ch) gate.connect(ch.input);
      this.monitorCh = ch;
    }
    const live = !!gate && !!ch && this.monitorLive();
    // Nur bei Wechsel planen: läuft während der Aufnahme alle 25 ms, jeder Aufruf hängte sonst zwei
    // weitere Ereignisse an die Automationsliste der Parameter
    if (gate === this.monitorSet.gate && ch === this.monitorSet.ch && live === this.monitorSet.live) return;
    this.monitorSet = { gate, ch, live };
    gate?.gain.setTargetAtTime(live ? 1 : 0, now, 0.005);
    ch?.play.gain.setTargetAtTime(live ? 0 : 1, now, 0.005);
  }

  /** Zuletzt geplanter Mithör-Zustand (syncMonitor) */
  private monitorSet: { gate: GainNode | null; ch: Channel | null; live: boolean } = { gate: null, ch: null, live: false };

  // ---------- Aufnahme ----------

  /**
   * Öffnet den Eingang. channels = 2 für eine Stereo-Spur: Liefert das Gerät (z. B. ein
   * USB-Interface oder Stereo-Mikrofon) zwei Kanäle, wird stereo aufgenommen, sonst mono.
   */
  async openMic(channels: 1 | 2 = 1): Promise<void> {
    if (this.micStream && this.micWant === channels) return;
    if (this.micStream) this.closeMic();
    this.micWant = channels;
    this.micStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: channels === 2 ? { ideal: 2 } : 1,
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
    // Eingang verschwindet (USB-Interface abgezogen, Recht entzogen): laufende Aufnahme beenden
    const stream = this.micStream;
    for (const track of stream.getAudioTracks()) {
      track.addEventListener('ended', () => {
        if (this.micStream !== stream) return;
        if (this._recording) this.onInterrupt?.('Eingang getrennt');
        else this.closeMic();
      });
    }
    this.micSource = this.ctx.createMediaStreamSource(this.micStream);
    const got = this.micStream.getAudioTracks()[0]?.getSettings().channelCount ?? 1;
    this.recChannels = channels === 2 && got >= 2 ? 2 : 1;
    this.recorder = new AudioWorkletNode(this.ctx, 'recorder-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 0,
      channelCount: this.recChannels,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers',
    });
    this.recorder.port.onmessage = (e: MessageEvent) => {
      const m = e.data;
      if (m.type === 'start') this.recFirstTime = m.time;
      else if (m.type === 'chunk') {
        // Ältere Worklets schicken einen einzelnen Kanal
        const data: Float32Array[] = Array.isArray(m.data) ? m.data : [m.data];
        data.forEach((d, c) => (this.recChunks[c] ??= []).push(d));
        if (this._recording) this.onRecData?.(data);
      } else if (m.type === 'done') this.recDone?.();
    };
    this.micSource.connect(this.recorder);
    this.micSource.connect(this.inputMeter);
    this.monitorGate = this.ctx.createGain();
    this.monitorGate.gain.value = 0;
    this.micSource.connect(this.monitorGate);
    this.monitorCh = null;
    this.syncMonitor();
    if (this.recChannels === 2) {
      this.inputSplit = this.ctx.createChannelSplitter(2);
      this.micSource.connect(this.inputSplit);
      this.inputSplit.connect(this.inputLR[0], 0);
      this.inputSplit.connect(this.inputLR[1], 1);
    }
  }

  /** Nimmt der geöffnete Eingang gerade stereo auf? */
  get micStereo(): boolean {
    return this.micStream !== null && this.recChannels === 2;
  }

  get micOpen(): boolean {
    return this.micStream !== null;
  }

  closeMic(): void {
    this.micStream?.getTracks().forEach((t) => t.stop());
    this.micSource?.disconnect();
    if (this.recorder) {
      this.recorder.port.onmessage = null;
      this.recorder.port.postMessage({ cmd: 'dispose' });
      this.recorder.disconnect();
    }
    this.inputSplit?.disconnect();
    this.inputSplit = null;
    this.monitorGate?.disconnect();
    this.monitorGate = null;
    if (this.monitorCh) this.monitorCh.play.gain.value = 1;
    this.monitorCh = null;
    this.micStream = null;
    this.micSource = null;
    this.recorder = null;
  }

  /**
   * Startet Aufnahme + Wiedergabe. preRoll Takte Vorlauf (Vorzähler bzw. Punch-Vorlauf),
   * countIn klickt diesen Vorlauf ein, wenn das Metronom aus ist.
   */
  async startRecording(p: Project, from: number, preRollBars: number, countIn: boolean, channels: 1 | 2 = 1, loop: LoopRecord | null = null): Promise<void> {
    await this.openMic(channels);
    this.recSilence = loop;
    this.recChunks = [];
    this.recFirstTime = 0;
    this._recording = true;
    this.recorder!.port.postMessage({ cmd: 'start', channels: this.recChannels });
    this.recWindow = recordWindow(p, from, loop?.range ?? null);
    const beat = 60 / p.bpm;
    const pre = beat * p.beatsPerBar * preRollBars;
    this.play(p, from - pre, loop?.range ?? null);
    if (countIn && !p.metronome) {
      for (let i = 0; i < p.beatsPerBar * preRollBars; i++) this.click(this.startCtxTime + i * beat + this.chainLatency, i % p.beatsPerBar === 0);
    }
  }

  /** Stoppt Aufnahme + Wiedergabe und liefert den latenzkorrigierten Take. */
  async stopRecording(latencyMs: number): Promise<RecordResult | null> {
    const t0 = this.startCtxTime;
    const pos0 = this.startPos;
    if (this.recorder) {
      // Der Recorder schickt seinen letzten Block und 'done'. Hängt der Kontext (vom System
      // angehalten), nicht ewig warten: dann zählt, was schon da ist.
      const done = new Promise<void>((r) => (this.recDone = r));
      this.recorder.port.postMessage({ cmd: 'stop' });
      await Promise.race([done, new Promise((r) => setTimeout(r, REC_STOP_TIMEOUT))]);
      this.recDone = null;
    }
    this._recording = false;
    this.recSilence = null;
    this.recWindow = null;
    this.stop();
    const chans = this.recChunks.map(concatChunks);
    this.recChunks = [];
    const length = Math.min(...chans.map((c) => c.length));
    if (!chans.length || length === 0) return null;
    const buffer = new AudioBuffer({ length, numberOfChannels: chans.length, sampleRate: this.ctx.sampleRate });
    chans.forEach((c, i) => buffer.copyToChannel(c.subarray(0, length), i));
    // Gespielt wurde um die Laufzeit der Kanalzüge später: der Take gehört um so viel nach vorn
    const start = takeStart(pos0, t0, this.recFirstTime, latencyMs) - this.chainLatency;
    return { buffer, start };
  }

  /**
   * Timeline-Position des ersten Samples der laufenden Aufnahme (wie stopRecording sie berechnet),
   * sobald der Recorder seinen Startzeitpunkt gemeldet hat; sonst null.
   */
  recordingStart(latencyMs: number): number | null {
    if (!this._recording || this.recFirstTime === 0) return null;
    return takeStart(this.startPos, this.startCtxTime, this.recFirstTime, latencyMs) - this.chainLatency;
  }

  /**
   * Loop-Aufnahme: Spur, die aufgenommen wird, und der Loop-Bereich. Wie in Pro Tools spielt diese
   * Spur im Aufnahmebereich nicht ab (man hört nicht den alten Take, während man den neuen singt).
   */
  private recSilence: LoopRecord | null = null;

  /** Clips, die eine Spur gerade abspielt: bei der Loop-Aufnahme ohne den Aufnahmebereich */
  private playClips(track: Track): Clip[] {
    const s = this.recSilence;
    if (!s || s.trackId !== track.id) return track.clips;
    const out: Clip[] = [];
    for (const c of track.clips) {
      // Feste ids für die Reste, damit erneutes Planen dieselben Clips wiedererkennt
      for (const r of replaceRange([{ ...c }], s.range.start, s.range.end)) out.push({ ...r, id: r.start > c.start ? `${c.id}~r` : c.id });
    }
    return out;
  }

  /** Kanalzahl der laufenden Aufnahme */
  get recordingChannels(): 1 | 2 {
    return this.recChannels;
  }

  /**
   * Misst die Roundtrip-Latenz per Loopback: Klicks über den Lautsprecher abspielen und
   * über das Mikrofon wieder einfangen. Auf Android funktioniert das mit dem eingebauten
   * Lautsprecher + Mikrofon. Ergebnis in ms oder null, wenn nichts erkannt wurde.
   */
  async measureLatency(): Promise<number | null> {
    this.measuring = true;
    try {
      return await this.runLatencyMeasurement();
    } finally {
      this.measuring = false;
    }
  }

  /** Läuft gerade eine Latenzmessung (Mikrofon offen, ohne scharfe Spur)? */
  measuring = false;

  private async runLatencyMeasurement(): Promise<number | null> {
    await this.openMic(this.micWant);
    const clicks = 6;
    const interval = 0.4;
    this.recChunks = [];
    const done = new Promise<void>((r) => (this.recDone = r));
    this.recorder!.port.postMessage({ cmd: 'start', channels: 1 });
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
    this.recorder!.port.postMessage({ cmd: 'stop' });
    await done;
    loud.disconnect();
    const all = concatChunks(this.recChunks[0] ?? []);
    this.recChunks = [];
    return detectLatency(all, this.ctx.sampleRate, this.recFirstTime, times, interval);
  }
}
