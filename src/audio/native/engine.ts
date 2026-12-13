// Native Audio-Engine der Desktop-App: Wiedergabe, Aufnahme, Fader/Pan/Mute und Meter laufen in
// Rust (src-tauri/src/audio/), nah am Treiber (ASIO, WASAPI, PipeWire, JACK, ALSA).
//
// NativeEngine erbt von der Web-Audio-Engine, damit die ganze Oberfläche unverändert bleibt:
// Dekodieren und Wellenformen laufen weiter über Web Audio. Der Web-Audio-Kontext bleibt
// angehalten und gibt nichts aus. Überschrieben wird, was die native Engine selbst macht, auch
// WAV-Export und Bounce in Place (offline in Rust, mit Plugins: src-tauri/src/audio/offline.rs).
import { AudioEngine, type LoopRecord, type RecordResult } from '../engine';
import { AUTO_PARAMS, type AutoParam, SEND_PARAMS, audibleStatic, audioValue, autoOn, staticValue, valueAt } from '../../automation';
import { clipGainDb, trackFades } from '../../fades';
import { replaceRange } from '../../clips';
import { type Clip, type Project, type Track, dbToGain, isBus, outputOf, projectLength } from '../../model';
import { type BounceOptions, type BounceResult, compact, tailLength, trackSpan } from '../export';
import { rackTail } from '../../fx/registry';
import type { Range } from '../../timeline';
import { AUTO_STEP, type AudioStatus, type Levels, type MeterValues, type MixSpec, type ParamSpec, type PollResult, type RenderSpec, type ReturnSpec, type MasterSpec, type TrackSpec, native, parseRender, parseTake } from './bridge';
import { mixTail, returnActive } from '../../auxsend';
import type { FxUnit } from '../../fx/types';
import { isKoloss, isPluginInstrument } from '../../midi/instrument';
import { timelineNotes } from '../../midi/notes';
import { nativeStrip } from './strip';
import { MONITOR_CODE, recordWindow } from '../../monitoring';
import { NativeMeter } from './meter';

/** Hat sich an den Clips etwas geändert (dann neuer Mix), oder nur an Pegeln (dann Parameter)? */
function clipKey(spec: MixSpec): string {
  return spec.tracks
    .map((t) => {
      const inst = t.inst?.length ? `:${t.inst.map((u) => `${u.plugin?.format}${u.plugin?.path}${u.plugin?.id}`).join()}:${JSON.stringify(t.notes)}` : '';
      // KOLOSS: nur ob es ihn gibt; Reglerwerte gehen ohne Neubau an die laufende Engine
      return `${t.id}:${t.stereo}:${t.out ?? ''}:${t.clips.map((c) => Object.values(c).join(',')).join(';')}${inst}${t.koloss ? ':k' : ''}`;
    })
    .join('|');
}

/** TAPE ECHO braucht das Tempo für SYNC (im Browser setTempo) */
function withTempo(fx: FxUnit[], bpm: number): FxUnit[] {
  return fx.map((u) => (u.type === 'echo' ? { ...u, params: { ...u.params, bpm } } : u));
}

/** Ausklang, den Export und Bounce für Plugins zusätzlich rendern (s); Stille am Ende fällt weg */
const PLUGIN_TAIL = 8;

/** Steckt in einem der Racks ein eingeschaltetes Plugin? */
function hasPlugins(racks: readonly FxUnit[][]): boolean {
  return racks.some((fx) => fx.some((u) => u.on && u.plugin));
}

/** Instrument-Plugin der Spur als Modul für die Engine (id "inst", Schlüssel "Spur/inst") */
function instUnits(t: Track): FxUnit[] {
  const i = t.instrument;
  return isPluginInstrument(i) && !t.hidden ? [{ id: 'inst', type: 'plugin', on: true, params: {}, plugin: i.plugin }] : [];
}

/** Hat die Spur Automation, die beim Rendern laufen muss? */
function automated(t: Track): boolean {
  return AUTO_PARAMS.some((param) => autoOn(t, param));
}

/** Stille am Ende weg, aber nie kürzer als keep Samples */
function trimTail(buf: AudioBuffer, keep: number): AudioBuffer {
  const chans = Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c));
  const length = tailLength(chans, keep);
  if (length >= buf.length) return buf;
  const out = new AudioBuffer({ length, numberOfChannels: chans.length, sampleRate: buf.sampleRate });
  chans.forEach((d, c) => out.copyToChannel(d.subarray(0, length), c));
  return out;
}

/** Wie oft die Engine abgefragt wird (ms): Position, Meter, Aussetzer */
const POLL_MS = 16;
/** In Ruhe (nichts läuft, kein Eingang, kein Signal, keine Bedienung seit IDLE_AFTER_MS) seltener */
const IDLE_POLL_MS = 200;
const IDLE_AFTER_MS = 3000;
/** Wie oft der Gerätezustand (Latenz, Blockgröße) aktualisiert wird (ms) */
const STATUS_MS = 1000;
/** Eigener Latenz-Feinabgleich in ms (localStorage), zusätzlich zur vom Treiber gemeldeten Latenz */
const OFFSET_KEY = 'fastdaw.native.offsetMs';

export function loadOffsetMs(): number {
  const v = Number(localStorage.getItem(OFFSET_KEY));
  return Number.isFinite(v) ? v : 0;
}

export function saveOffsetMs(ms: number): void {
  localStorage.setItem(OFFSET_KEY, String(Math.round(ms * 10) / 10));
}

export class NativeEngine extends AudioEngine {
  readonly native = true;
  status: AudioStatus;
  /** Gerätezustand hat sich geändert (Latenz-Anzeige) */
  onStatus: ((s: AudioStatus) => void) | null = null;

  private xruns: { total: number };
  private uploaded = new Set<string>();
  private uploading = new Map<string, Promise<void>>();
  /** Aufträge an die Engine der Reihe nach (Mix vor Play usw.) */
  private chain: Promise<unknown> = Promise.resolve();
  private lastClipKey = '';
  private lastParams = '';
  /** Zuletzt gesendeter Kanalzug je Spur (JSON) */
  private lastStrips = new Map<string, string>();
  /** Pegelreduktion je Spur aus der letzten Abfrage (dB) */
  private reductions = new Map<string, number>();
  /** Zuletzt gesendetes FX-Rack je Spur (JSON) */
  private lastFx = new Map<string, string>();
  private lastKoloss = new Map<string, string>();
  private lastMaster = '';
  /** Pegelreduktion der Rack-Module aus der letzten Abfrage, Schlüssel "Spur-ID/Modul-ID" */
  private fxReductions: Record<string, number> = {};
  /** Gelernte Rauschbilder aus der Engine, bis die Oberfläche sie abholt */
  private learned = new Map<string, number[]>();
  private pluginErrors: Record<string, string> = {};
  /** Zuletzt abgeholte Plugin-Zustände ("Rack-ID/Modul-ID" → Base64), überleben Rückgängig */
  private pluginStates = new Map<string, string>();
  private spec: MixSpec | null = null;
  private syncQueued = false;

  private _nplaying = false;
  private _nrecording = false;
  private nloop: Range | null = null;
  private nstartPos = 0;
  private pollPos = 0;
  private pollAt = 0;
  private lastPos = 0;
  private recFirst: number | null = null;
  private silence: LoopRecord | null = null;
  private micCount: 0 | 1 | 2 = 0;

  private meters = new Map<string, NativeMeter[]>();
  private masterFake: [NativeMeter, NativeMeter];
  private inputFake: [NativeMeter, NativeMeter];
  private lastError: string | null = null;

  constructor(status: AudioStatus) {
    const xruns = { total: 0 };
    super({ sampleRate: status.sampleRate || undefined, underruns: () => ({ underrunEvents: xruns.total, underrunDuration: 0 }) });
    this.xruns = xruns;
    this.status = status;
    // Der Web-Audio-Kontext dient nur noch zum Dekodieren und Exportieren: nichts ausgeben
    void this.ctx.suspend();
    const sr = this.ctx.sampleRate;
    this.masterFake = [new NativeMeter(sr), new NativeMeter(sr)];
    this.inputFake = [new NativeMeter(sr), new NativeMeter(sr)];
    this.pollLoop();
    this.statusLoop();
  }

  // ---------- Zustand ----------

  override async resume(): Promise<void> {
    /* Der Web-Audio-Kontext bleibt angehalten */
  }

  override get playing(): boolean {
    return this._nplaying;
  }

  override get recording(): boolean {
    return this._nrecording || this.noteRec;
  }

  override startNoteRecording(p: Project, from: number, preRollBars: number, countIn: boolean, loop: Range | null): void {
    this.noteRec = true;
    const pre = (60 / p.bpm) * p.beatsPerBar * preRollBars;
    void this.startNative(p, from - pre, loop, null, countIn && !p.metronome ? from : null);
  }

  override get looping(): boolean {
    return this._nplaying && this.nloop !== null;
  }

  override get outputLatency(): number {
    return this.status.outLatencyMs / 1000;
  }

  /** Roundtrip laut Treiber (Eingang + Ausgang) in ms */
  get roundTripMs(): number {
    return this.status.inLatencyMs + this.status.outLatencyMs;
  }

  override estimateLatencyMs(): number {
    return Math.round(this.roundTripMs);
  }

  /** Die Aufnahme wird schon über die Zeitstempel des Treibers ausgerichtet; dazu nur der Feinabgleich */
  override latencyOverrideMs(): number {
    return Math.round(this.roundTripMs + loadOffsetMs());
  }

  override async measureLatency(): Promise<number | null> {
    throw new Error('In der Desktop-App kommt die Latenz vom Audiotreiber (Session-Menü → Audio-Engine)');
  }

  // ---------- Meter ----------

  private fake(id: string, n: 1 | 2): NativeMeter[] {
    let m = this.meters.get(id);
    if (!m || m.length !== n) {
      m = Array.from({ length: n }, () => new NativeMeter(this.ctx.sampleRate));
      this.meters.set(id, m);
    }
    return m;
  }

  override metersFor(trackId: string): AnalyserNode[] | undefined {
    const t = this.spec?.tracks.find((x) => x.id === trackId);
    if (!t) return undefined;
    return this.fake(trackId, t.stereo ? 2 : 1) as unknown as AnalyserNode[];
  }

  override inputMeters(): AnalyserNode[] {
    return (this.micCount === 2 ? this.inputFake : [this.inputFake[0]]) as unknown as AnalyserNode[];
  }

  override get masterMeters(): readonly [AnalyserNode, AnalyserNode] {
    return this.masterFake as unknown as [AnalyserNode, AnalyserNode];
  }

  override returnMeter(index: number): AnalyserNode | undefined {
    return this.fake(`aux:${index}`, 1)[0] as unknown as AnalyserNode;
  }

  // ---------- Mix ----------

  /** Pegel einer Spur (Fader, Mute/Solo, Automation), Pan und Sends */
  private levels(p: Project, t: Track, pos: number | null): Levels {
    const at = (tr: Track, param: AutoParam) => (pos !== null && autoOn(tr, param) ? valueAt(tr.auto[param], pos, param, staticValue(tr, param)) : staticValue(tr, param));
    const audible = (tr: Track) => audibleStatic(p, tr) && !(pos !== null && autoOn(tr, 'mute') && at(tr, 'mute') >= 0.5);
    const level = (tr: Track) => (audible(tr) ? audioValue('volume', at(tr, 'volume')) : 0);
    // Sends wie in auxbus.ts: PRE vor dem Fader, aber hinter Mute/Solo; POST hinter dem Pan
    const on = audible(t) ? 1 : 0;
    const send = (i: 0 | 1) => {
      const s = t.sends[i];
      const g = s ? audioValue(SEND_PARAMS[i], at(t, SEND_PARAMS[i])) : 0;
      return s?.pre ? g * on : g;
    };
    // Routing-Ordner sind eigene Kanäle in der Engine (wie im Browser): kein Faktor mehr hier
    // Mithören: nur die scharfe Spur; wann sie den Eingang hört (Auto Input), entscheidet die Engine
    const monitor = t.armed && !t.instrument ? MONITOR_CODE[this.monitorMode] : 0;
    return { gain: level(t), pan: at(t, 'pan'), bus: 1, sends: [send(0), send(1)], pre: [!!t.sends[0]?.pre, !!t.sends[1]?.pre], active: false, monitor };
  }

  /** AUX-Returns: Rack, Fader, Mute; rechnen nur mit offenem Send (returnActive) */
  private returnSpecs(p: Project): ReturnSpec[] {
    return p.returns.map((r, i) => ({
      id: `aux:${i}`,
      stereo: true,
      clips: [],
      fx: withTempo(r.fx, p.bpm),
      gain: r.mute ? 0 : dbToGain(r.volumeDb),
      pan: 0,
      bus: 1,
      sends: [0, 0],
      pre: [false, false],
      active: returnActive(p.tracks, p.returns, i),
      monitor: 0,
    }));
  }

  private nativeClips(t: Track): Clip[] {
    const s = this.silence;
    if (!s || s.trackId !== t.id) return t.clips;
    return t.clips.flatMap((c) => replaceRange([{ ...c }], s.range.start, s.range.end));
  }

  /** Kanal einer Spur bzw. eines Routing-Ordners für die Engine */
  private channelSpec(p: Project, t: Track, clips: Clip[], levels: Levels): TrackSpec {
    // Instrument-Plugin: die Engine spielt die Noten selbst, gerechnete Puffer gibt es nicht
    const inst = instUnits(t);
    const used = inst.length ? [] : clips.filter((c) => this.buffers.has(c.bufferId));
    const fades = trackFades(used);
    return {
      id: t.id,
      stereo: t.stereo,
      folder: isBus(t),
      out: outputOf(p, t),
      ...levels,
      strip: nativeStrip(t.eq, t.comp),
      fx: withTempo(t.fx, p.bpm),
      ...(inst.length ? { inst, notes: timelineNotes(clips, p.bpm) } : {}),
      // KOLOSS: live gespielte Tasten klingen in der Engine (über ASIO/JACK), die Clips bleiben gerechnete Puffer
      ...(isKoloss(t.instrument) && t.kind !== 'folder' ? { koloss: { params: t.instrument.koloss, bpm: p.bpm } } : {}),
      clips: used.map((c) => {
        const f = fades.get(c.id)!;
        return { buffer: c.bufferId, start: c.start, offset: c.offset, duration: c.duration, gain: dbToGain(clipGainDb(c)), fadeIn: f.fadeIn, fadeOut: f.fadeOut, inShape: f.inShape, outShape: f.outShape };
      }),
    };
  }

  private buildSpec(p: Project): MixSpec {
    const pos = this._nplaying ? this.position() : null;
    // Routing-Ordner kommen als eigene Kanäle mit (EQ, Kompressor, Rack, Pan, Sends, Meter),
    // ihre Spuren spielen dort hinein; einfache Ordner haben keinen Kanal
    const tracks = p.tracks.filter((t) => !t.hidden && (t.kind !== 'folder' || isBus(t))).map((t) => this.channelSpec(p, t, this.nativeClips(t), this.levels(p, t, pos)));
    return { tracks, returns: this.returnSpecs(p), masterGain: dbToGain(p.masterDb) };
  }

  private queue<T>(f: () => Promise<T>): Promise<T> {
    const next = this.chain.then(f);
    this.chain = next.catch((e) => console.warn('Native Engine:', e));
    return next;
  }

  /** Fehlende Aufnahmen hochladen (einmal je Aufnahme) */
  private ensureUploaded(ids: Iterable<string>): Promise<void> {
    const jobs: Promise<void>[] = [];
    for (const id of ids) {
      if (this.uploaded.has(id)) continue;
      const buf = this.buffers.get(id);
      if (!buf) continue;
      let job = this.uploading.get(id);
      if (!job) {
        job = native.upload(id, buf).then(() => {
          this.uploaded.add(id);
          this.uploading.delete(id);
        });
        this.uploading.set(id, job);
      }
      jobs.push(job);
    }
    return Promise.all(jobs).then(() => {});
  }

  /** Desktop: Vorhören trocken über eine eigene Web-Audio-Ausgabe (siehe MidiRenderer.preview) */
  override previewInput(): AudioNode | null {
    return null;
  }

  /** Neu gerechnete MIDI-Clips: neu hochladen, die Engine baut den Mix mit dem neuen Puffer um */
  override refreshBuffers(ids: readonly string[]): void {
    for (const id of ids) {
      this.uploaded.delete(id);
      this.uploading.delete(id);
    }
    this.lastClipKey = '';
    if (this.project_) this.sync(this.project_);
  }

  override sync(p: Project): void {
    super.sync(p);
    this.project_ = p;
    this.wakePoll();
    // Viele Änderungen in einem Zug (Fader ziehen) zu einem Auftrag bündeln
    if (this.syncQueued) return;
    this.syncQueued = true;
    queueMicrotask(() => {
      this.syncQueued = false;
      void this.pushMix();
    });
  }

  private project_: Project | null = null;

  /** Mithören: die Engine bekommt den Modus mit den Pegeln der scharfen Spur */
  protected override syncMonitor(): void {
    if (!this.project_ || this.syncQueued) return;
    this.syncQueued = true;
    queueMicrotask(() => {
      this.syncQueued = false;
      void this.pushMix();
    });
  }

  /** Mix an die Engine: neue Clips → ganzer Mix, sonst nur Pegel */
  private pushMix(): Promise<void> {
    const p = this.project_;
    if (!p) return Promise.resolve();
    const spec = this.buildSpec(p);
    this.spec = spec;
    const key = clipKey(spec);
    const all = [...spec.tracks, ...spec.returns];
    const params: ParamSpec[] = all.map((t) => ({ id: t.id, gain: t.gain, pan: t.pan, bus: t.bus, sends: t.sends, pre: t.pre, active: t.active, monitor: t.monitor }));
    const paramKey = JSON.stringify([params, spec.masterGain]);
    const strips = new Map(spec.tracks.map((t) => [t.id, JSON.stringify(t.strip)]));
    const racks = new Map(all.map((t) => [t.id, JSON.stringify(t.fx)]));
    const kolosses = new Map(spec.tracks.filter((t) => t.koloss).map((t) => [t.id, JSON.stringify(t.koloss)]));
    if (key !== this.lastClipKey) {
      this.lastClipKey = key;
      this.lastKoloss = kolosses;
      this.lastParams = paramKey;
      this.lastStrips = strips;
      this.lastFx = racks;
      const ids = new Set(spec.tracks.flatMap((t) => t.clips.map((c) => c.buffer)));
      return Promise.all([
        this.queue(async () => {
          await this.ensureUploaded(ids);
          await native.mix(spec);
        }),
        this.pushMaster(p),
      ]).then(() => {});
    }
    const jobs: Promise<void>[] = [this.pushMaster(p)];
    // EQ/Kompressor-Regler: nur die geänderten Kanalzüge, der Mix (und der Filterzustand) bleibt
    const changed = spec.tracks.filter((t) => this.lastStrips.get(t.id) !== strips.get(t.id));
    if (changed.length) {
      this.lastStrips = strips;
      jobs.push(this.queue(() => native.strips(changed.map((t) => ({ id: t.id, strip: t.strip })))));
    }
    // FX-Rack: Werte und IN gehen einzeln, neue Module/Reihenfolge baut die Engine selbst um
    for (const t of all) {
      if (this.lastFx.get(t.id) === racks.get(t.id)) continue;
      jobs.push(this.queue(() => native.fx(t.id, t.fx)));
    }
    this.lastFx = racks;
    // KOLOSS-Regler, Preset, Tempo: direkt an die laufende Engine (Stimmen klingen weiter)
    for (const t of spec.tracks) {
      if (!t.koloss || this.lastKoloss.get(t.id) === kolosses.get(t.id)) continue;
      const k = t.koloss;
      jobs.push(this.queue(() => native.koloss(t.id, k)));
    }
    this.lastKoloss = kolosses;
    if (paramKey !== this.lastParams) {
      this.lastParams = paramKey;
      jobs.push(this.queue(() => native.params(params, spec.masterGain)));
    }
    return Promise.all(jobs).then(() => {});
  }

  /** Master-Sektion: nur bei Änderung (Rack-Werte zerlegt die Engine selbst wie bei Spuren) */
  private pushMaster(p: Project): Promise<void> {
    const { input, eq, comp, width, limiter } = p.master;
    const master: MasterSpec = { input, eq, comp, width, limiter, fx: withTempo(p.master.fx, p.bpm), mono: this.mono, compare: this.compareDb };
    const key = JSON.stringify(master);
    if (key === this.lastMaster) return Promise.resolve();
    this.lastMaster = key;
    return this.queue(() => native.master(master));
  }

  override get mono(): boolean {
    return super.mono;
  }

  /** MONO-Abhörschalter: rechnet die native Engine hinter den Metern */
  override set mono(on: boolean) {
    super.mono = on;
    if (this.project_) void this.pushMix();
  }

  private compareDb: number | null = null;

  override setCompare(on: boolean, gainDb: number): void {
    this.compareDb = on ? gainDb : null;
    if (this.project_) void this.pushMix();
  }

  private scopeOn = false;
  private scopeRing = new Float32Array(8192);
  private scopePos = 0;

  /** Spektrum: Samples kommen mit der Abfrage, solange jemand danach fragt */
  override readScope(out: Float32Array): boolean {
    if (!this.scopeOn) {
      this.scopeOn = true;
      void native.scope(true).catch(() => {});
      this.wakePoll();
    }
    this.scopeAsked = performance.now();
    const ring = this.scopeRing;
    const n = Math.min(out.length, ring.length);
    for (let i = 0; i < n; i++) out[i] = ring[(this.scopePos - n + i + ring.length * 2) % ring.length];
    return true;
  }

  private scopeAsked = 0;

  // ---------- Transport ----------

  override position(): number {
    if (!this._nplaying) return this.nstartPos;
    let pos = this.pollPos + (performance.now() - this.pollAt) / 1000;
    const loop = this.nloop;
    if (loop && pos >= loop.end && this.pollPos < loop.end) pos = loop.start + (pos - loop.end);
    // Nicht rückwärts zittern (die Engine meldet blockweise)
    if (pos < this.lastPos && this.lastPos - pos < 0.05) pos = this.lastPos;
    this.lastPos = pos;
    return pos;
  }

  override play(p: Project, from: number, loop: Range | null = null): void {
    this.startNative(p, from, loop, null);
  }

  private startNative(p: Project, from: number, loop: Range | null, record: { channels: 1 | 2; countInUntil: number | null; window: Range } | null, countInUntil: number | null = null): Promise<void> {
    this.project_ = p;
    this.nloop = loop && from < loop.end ? loop : null;
    this.nstartPos = from;
    this._nplaying = true;
    this.pollPos = from - this.outputLatency;
    this.pollAt = performance.now();
    this.lastPos = -Infinity;
    this.dropouts.start();
    this.wakePoll();
    void this.pushMix();
    const metro = native.metronome.bind(null, p.metronome, p.bpm, p.beatsPerBar, record?.countInUntil ?? countInUntil);
    return this.queue(async () => {
      await metro();
      if (record) await native.recStart(from, this.nloop, record.window);
      else await native.play(from, this.nloop);
    });
  }

  override stop(): void {
    if (this._nplaying) this.nstartPos = Math.max(0, this.position());
    this._nplaying = false;
    this.nloop = null;
    void this.queue(() => native.stop());
    if (this.project_) this.sync(this.project_);
  }

  override seek(pos: number): void {
    this.nstartPos = Math.max(0, pos);
  }

  override setMetronome(p: Project): void {
    void this.queue(() => native.metronome(p.metronome, p.bpm, p.beatsPerBar, null));
  }

  // ---------- Aufnahme ----------

  override get micOpen(): boolean {
    return this.micCount > 0;
  }

  override get micStereo(): boolean {
    return this.micCount === 2;
  }

  override get recordingChannels(): 1 | 2 {
    return this.micCount === 2 ? 2 : 1;
  }

  override async openMic(channels: 1 | 2 = 1): Promise<void> {
    const n = await this.queue(() => native.openMic(channels));
    this.micCount = n === 2 ? 2 : 1;
    this.wakePoll();
  }

  override closeMic(): void {
    this.micCount = 0;
    void this.queue(() => native.closeMic());
  }

  override async startRecording(p: Project, from: number, preRollBars: number, countIn: boolean, channels: 1 | 2 = 1, loop: LoopRecord | null = null): Promise<void> {
    await this.openMic(channels);
    // Loop-Aufnahme: die aufnehmende Spur spielt im Loop-Bereich nicht (wie im Browser)
    this.silence = loop;
    this.recFirst = null;
    this._nrecording = true;
    this.recWindow = recordWindow(p, from, loop?.range ?? null);
    const pre = (60 / p.bpm) * p.beatsPerBar * preRollBars;
    try {
      await this.startNative(p, from - pre, loop?.range ?? null, { channels, countInUntil: countIn && !p.metronome ? from : null, window: this.recWindow });
    } catch (e) {
      // Engine hat die Aufnahme nicht gestartet: nicht weiter so tun, als liefe sie (sonst sperrt
      // "Aufnahme läuft" das R der Spuren und der nächste Druck auf Aufnahme stoppt nur)
      this._nplaying = false;
      this._nrecording = false;
      this.recWindow = null;
      this.silence = null;
      this.nloop = null;
      void this.queue(() => native.stop());
      throw e;
    }
  }

  override async stopRecording(): Promise<RecordResult | null> {
    this.nstartPos = this._nplaying ? Math.max(0, this.position()) : this.nstartPos;
    this._nplaying = false;
    this._nrecording = false;
    this.recWindow = null;
    this.nloop = null;
    const raw = await this.queue(() => native.recStop());
    this.silence = null;
    if (this.project_) this.sync(this.project_);
    const take = parseTake(raw);
    if (!take || !take.channels.length || !take.channels[0].length || !Number.isFinite(take.start)) return null;
    const length = take.channels[0].length;
    const buffer = new AudioBuffer({ length, numberOfChannels: take.channels.length, sampleRate: this.ctx.sampleRate });
    take.channels.forEach((c, i) => buffer.copyToChannel(c as Float32Array<ArrayBuffer>, i));
    if (take.overflows) console.warn('Native Aufnahme: Ring übergelaufen', take.overflows);
    // Der Start kommt schon latenzkorrigiert (Zeitstempel des Treibers); dazu der Feinabgleich
    return { buffer, start: take.start - loadOffsetMs() / 1000 };
  }

  override recordingStart(): number | null {
    return this._nrecording && this.recFirst !== null ? this.recFirst - loadOffsetMs() / 1000 : null;
  }

  // ---------- Abfrage ----------

  private apply(r: PollResult): void {
    const set = (m: NativeMeter[], v: MeterValues) => {
      m[0]?.set(v[0], v[1]);
      m[1]?.set(v[2], v[3]);
    };
    for (const [id, v] of Object.entries(r.meters)) {
      if (id.startsWith('aux:')) {
        // Return: ein Meter für beide Seiten (wie der AnalyserNode im Browser)
        this.fake(id, 1)[0].set(Math.max(v[0], v[2]), Math.sqrt((v[1] * v[1] + v[3] * v[3]) / 2));
        continue;
      }
      const t = this.spec?.tracks.find((x) => x.id === id);
      if (t) set(this.fake(id, t.stereo ? 2 : 1), v);
    }
    this.reductions = new Map(Object.entries(r.gr));
    this.fxReductions = r.fx;
    for (const [k, v] of Object.entries(r.learn ?? {})) this.learned.set(k, v);
    this.pluginErrors = r.pluginErrors ?? {};
    if (r.pluginsDirty) this.onPluginsDirty?.();
    set(this.masterFake, r.master);
    // GR-Zeiger des Bus-Kompressors und LED des Limiters in der Master-Sektion
    const m = this.project_?.master;
    this.bus.compGr = m?.comp.on ? r.masterGr[0] : 0;
    this.bus.limitGr = m?.limiter.on ? r.masterGr[1] : 0;
    set(this.inputFake, r.input);
    // Lautheit und Spektrum der Mastering-Konsole
    for (const [i, key] of [[0, 'out'], [1, 'in']] as const) {
      const q = this.loud[key];
      for (const v of r.loud?.[i] ?? []) q.push(v);
      if (q.length > 600) q.splice(0, q.length - 600);
    }
    if (r.scope?.length) {
      const ring = this.scopeRing;
      for (const v of r.scope) {
        ring[this.scopePos] = v;
        this.scopePos = (this.scopePos + 1) % ring.length;
      }
    }
    if (this.scopeOn && performance.now() - this.scopeAsked > 1000) {
      this.scopeOn = false;
      void native.scope(false).catch(() => {});
    }
    if (this._nplaying && r.playing) {
      this.pollPos = r.pos;
      this.pollAt = performance.now();
    }
    if (r.xruns !== this.xruns.total) {
      this.xruns.total = r.xruns;
      if (this._nplaying && this.dropouts.check() > 0) this.onDropout?.(this.dropouts.total);
    }
    if (r.error && r.error !== this.lastError && (this._nplaying || this._nrecording)) this.onInterrupt?.(`Audiotreiber: ${r.error}`);
    this.lastError = r.error;
  }

  /** Pegelreduktion des Kanal-Kompressors (dB), gemessen in der nativen Engine */
  override gainReduction(trackId: string): number {
    const t = this.project_?.tracks.find((x) => x.id === trackId);
    return t?.comp.on ? (this.reductions.get(trackId) ?? 0) : 0;
  }

  override pluginError(host: string, unitId: string): string | undefined {
    return this.pluginErrors[`${host}/${unitId}`];
  }

  override get hostsPlugins(): boolean {
    return true;
  }

  /**
   * Zustände verstellter Plugins abholen und in die Module schreiben. Der Zwischenspeicher sorgt
   * dafür, dass ein Rückgängig (älterer Projektstand) keinen alten Zustand speichert.
   */
  override async flushPluginStates(p: Project): Promise<void> {
    const racks: [string, FxUnit[]][] = [...p.tracks.map((t) => [t.id, [...t.fx, ...instUnits(t)]] as [string, FxUnit[]]), ...p.returns.map((r, i) => [`aux:${i}`, r.fx] as [string, FxUnit[]]), ['master', p.master.fx]];
    if (!racks.some(([, fx]) => fx.some((u) => u.plugin))) return;
    try {
      for (const [k, v] of Object.entries(await this.queue(() => native.pluginStates(false)))) this.pluginStates.set(k, v);
    } catch (e) {
      console.warn('Plugin-Zustände nicht abgeholt', e);
    }
    for (const [host, fx] of racks) {
      for (const u of fx) {
        const s = u.plugin && this.pluginStates.get(`${host}/${u.id}`);
        if (s) u.plugin!.state = s;
      }
    }
  }

  // ---------- Export und Bounce (offline in der nativen Engine, mit Plugins) ----------

  /** Bounce to Disk: derselbe Mix wie bei der Wiedergabe, samt Plugins und Master-Sektion */
  override async renderMix(p: Project, onProgress?: (f: number) => void): Promise<AudioBuffer> {
    await this.flushPluginStates(p);
    const sr = this.ctx.sampleRate;
    const active = p.tracks.filter((t) => !t.hidden && (t.kind !== 'folder' || isBus(t)));
    const base = projectLength(p) + 0.5 + mixTail(p);
    const plugins = hasPlugins([...active.map((t) => [...t.fx, ...instUnits(t)]), ...p.returns.map((r) => r.fx), p.master.fx]);
    const length = base + (plugins ? PLUGIN_TAIL : 0);
    const auto: Record<string, string> = {};
    const tracks: TrackSpec[] = [];
    for (const t of active) {
      tracks.push(this.channelSpec(p, t, t.clips, { ...this.levels(p, t, null), monitor: 0 }));
      if (automated(t)) auto[t.id] = await this.uploadAuto(t.id, 0, length, sr, (pos) => this.levels(p, t, pos));
    }
    const { input, eq, comp, width, limiter } = p.master;
    const buf = await this.renderNative(
      {
        mix: { tracks, returns: this.returnSpecs(p).map((r) => ({ ...r, monitor: 0 })), masterGain: dbToGain(p.masterDb) },
        master: { input, eq, comp, width, limiter, fx: withTempo(p.master.fx, p.bpm), mono: false, compare: null },
        start: 0,
        length,
        auto,
        direct: false,
        bpm: p.bpm,
      },
      onProgress,
    );
    // Ausklang der Plugins (Hall usw.) nur so weit, wie noch etwas zu hören ist
    return plugins ? trimTail(buf, Math.ceil(base * buf.sampleRate)) : buf;
  }

  /** Bounce in Place: eine Spur mit Kanalzug, Rack und Plugins, auf Wunsch mit Fader und Pan */
  override async renderTrack(p: Project, t: Track, opts: BounceOptions, onProgress?: (f: number) => void): Promise<BounceResult | null> {
    const span = trackSpan(t);
    if (!span) return null;
    await this.flushPluginStates(p);
    const sr = this.ctx.sampleRate;
    const keep = span.end - span.start;
    const length = keep + rackTail(t.fx, p.bpm) + (hasPlugins([t.fx, instUnits(t)]) ? PLUGIN_TAIL : 0);
    // Wie export.ts postFader: Fader, Pan und Mute-Automation, aber kein festes Mute/Solo
    const levels = (pos: number): Levels => {
      const at = (param: AutoParam) => (autoOn(t, param) ? valueAt(t.auto[param], pos, param, staticValue(t, param)) : staticValue(t, param));
      const muted = autoOn(t, 'mute') && at('mute') >= 0.5;
      return { gain: muted ? 0 : audioValue('volume', at('volume')), pan: at('pan'), bus: 1, sends: [0, 0], pre: [false, false], active: false, monitor: 0 };
    };
    const auto: Record<string, string> = {};
    if (opts.postFader && automated(t)) auto[t.id] = await this.uploadAuto(t.id, span.start, length, sr, levels);
    const ch = { ...this.channelSpec(p, t, t.clips, levels(span.start)), folder: false, out: null };
    const buf = await this.renderNative(
      { mix: { tracks: [ch], returns: [], masterGain: 1 }, master: null, start: span.start, length, auto, direct: !opts.postFader, bpm: p.bpm },
      onProgress,
    );
    return { buffer: compact(buf, Math.ceil(keep * buf.sampleRate)), start: span.start };
  }

  /** Automation eines Kanals als Tabelle in die Engine laden (Pegel, Pan, Send A, Send B je AUTO_STEP) */
  private async uploadAuto(id: string, from: number, length: number, sr: number, at: (pos: number) => Levels): Promise<string> {
    const count = Math.ceil((length * sr) / AUTO_STEP) + 2;
    const data = new Float32Array(count * 4);
    for (let k = 0; k < count; k++) {
      const lv = at(from + (k * AUTO_STEP) / sr);
      data[k] = lv.gain;
      data[count + k] = lv.pan;
      data[2 * count + k] = lv.sends[0];
      data[3 * count + k] = lv.sends[1];
    }
    const key = `auto:${id}:${++this.autoSeq}`;
    await native.uploadRaw(key, 4, data);
    return key;
  }

  private autoSeq = 0;

  private async renderNative(spec: RenderSpec, onProgress?: (f: number) => void): Promise<AudioBuffer> {
    await this.ensureUploaded(new Set(spec.mix.tracks.flatMap((t) => t.clips.map((c) => c.buffer))));
    const timer = onProgress
      ? setInterval(() => {
          native
            .renderProgress()
            .then((f) => f !== null && onProgress(f))
            .catch(() => {});
        }, 250)
      : undefined;
    try {
      const { sampleRate, channels } = parseRender(await native.render(spec));
      const out = new AudioBuffer({ length: Math.max(1, channels[0].length), numberOfChannels: 2, sampleRate });
      channels.forEach((d, c) => out.copyToChannel(d as Float32Array<ArrayBuffer>, c));
      return out;
    } finally {
      clearInterval(timer);
    }
  }

  /** Live gespielte Taste an ein Instrument-Plugin oder den KOLOSS (die Engine spielt über ASIO/JACK) */
  override liveNote(t: Track, pitch: number, vel: number): boolean {
    if (!isPluginInstrument(t.instrument) && !(isKoloss(t.instrument) && this.lastKoloss.has(t.id))) return false;
    void native.note(t.id, pitch, vel).catch(() => {});
    return true;
  }

  /** Oberfläche eines Plugins öffnen */
  openPluginEditor(host: string, unitId: string, title: string): Promise<void> {
    return native.pluginEditor(`${host}/${unitId}`, title);
  }

  /** Pegelreduktion eines Rack-Moduls (dB), auch auf Returns ("aux:0") und Master ("master") */
  override fxReduction(host: string, unitId: string): number {
    return this.fxReductions[`${host}/${unitId}`] ?? 0;
  }

  override fxLearned(host: string, unitId: string): number[] | null {
    const k = `${host}/${unitId}`;
    const v = this.learned.get(k) ?? null;
    this.learned.delete(k);
    return v;
  }

  /** Letzte Änderung oder letztes Signal (performance.now), für die Abfragerate in Ruhe */
  private activeAt = 0;

  private pollLoop(): void {
    let autoAt = 0;
    const tick = async () => {
      let wait = POLL_MS;
      try {
        const r = await native.poll();
        this.apply(r);
        // 60 Abfragen pro Sekunde (IPC + JSON in beiden Richtungen) nur, wenn sich etwas tut
        const t = performance.now();
        const signal = r.master[0] > 1e-4 || r.master[2] > 1e-4;
        if (this._nplaying || this._nrecording || this.micCount > 0 || this.scopeOn || signal) this.activeAt = t;
        if (t - this.activeAt > IDLE_AFTER_MS) wait = IDLE_POLL_MS;
        if (this._nrecording && this.recFirst === null) this.recFirst = await native.recPosition();
        // Automation während der Wiedergabe: Pegel laufend nachführen
        const p = this.project_;
        const now = performance.now();
        if (p && this._nplaying && now - autoAt > 20 && p.tracks.some((t) => t.auto && t.auto.mode !== 'off')) {
          autoAt = now;
          void this.pushMix();
        }
      } catch (e) {
        console.warn('Native Engine: Abfrage fehlgeschlagen', e);
      }
      if (wait === POLL_MS) setTimeout(() => void tick(), wait);
      else {
        // Ruhig: lange warten, aber bei Bedienung oder Transport sofort weiter (kickPoll)
        const h = setTimeout(() => {
          this.kickPoll = null;
          void tick();
        }, wait);
        this.kickPoll = () => {
          clearTimeout(h);
          this.kickPoll = null;
          void tick();
        };
      }
    };
    void tick();
  }

  /** Wartet die Abfrage gerade lange (Ruhe): sofort abfragen */
  private kickPoll: (() => void) | null = null;

  private wakePoll(): void {
    this.activeAt = performance.now();
    this.kickPoll?.();
  }

  private statusLoop(): void {
    const tick = async () => {
      try {
        this.status = await native.status();
        this.onStatus?.(this.status);
        // Aufnahmen im Hintergrund vorladen, damit Play sofort startet; gelöschte freigeben
        if (!this._nplaying) {
          const missing = [...this.buffers.keys()].filter((id) => !this.uploaded.has(id));
          if (missing.length) await this.ensureUploaded(missing);
          const gone = [...this.uploaded].filter((id) => !this.buffers.has(id));
          if (gone.length) {
            gone.forEach((id) => this.uploaded.delete(id));
            await native.dropBuffers([...this.uploaded]);
          }
          if (missing.length && this.project_) this.sync(this.project_);
        }
      } catch (e) {
        console.warn('Native Engine: Status fehlgeschlagen', e);
      }
      setTimeout(() => void tick(), STATUS_MS);
    };
    void tick();
  }

  /** Nach Änderung der Geräte-Einstellungen */
  async reconfigure(status: AudioStatus): Promise<void> {
    this.status = status;
    this.onStatus?.(status);
    // Streams wurden neu aufgebaut: Mix kommt in der Engine wieder an (sie merkt ihn sich)
    this.lastClipKey = '';
    this.lastMaster = '';
    if (this.project_) this.sync(this.project_);
  }
}
