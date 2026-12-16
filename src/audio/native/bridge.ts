// Verbindung zur nativen Audio-Engine der Desktop-App (src-tauri/). Im Browser gibt es sie nicht:
// isDesktop() ist dann false und keiner der Befehle wird aufgerufen.
import { invoke, isTauri } from '@tauri-apps/api/core';
import type { NativeStrip } from './strip';
import type { FxUnit } from '../../fx/types';
import type { MasterBus } from '../../master';
import type { KolossParams } from '../../midi/koloss/params';

/** Läuft die Oberfläche in der Desktop-App (Tauri)? */
export function isDesktop(): boolean {
  try {
    return isTauri();
  } catch {
    return false;
  }
}

export interface AudioConfig {
  host: string | null;
  output: string | null;
  input: string | null;
  sampleRate: number | null;
  buffer: number | null;
  outChannel: number;
  inChannel: number;
}

export interface DeviceInfo {
  id: string;
  name: string;
  channels: number;
  rates: number[];
  bufferMin: number | null;
  bufferMax: number | null;
}

export interface HostInfo {
  name: string;
  outputs: DeviceInfo[];
  inputs: DeviceInfo[];
}

export interface AudioStatus {
  running: boolean;
  host: string;
  output: string;
  input: string;
  sampleRate: number;
  buffer: number | null;
  block: number;
  outChannels: number;
  inChannels: number;
  outLatencyMs: number;
  inLatencyMs: number;
  xruns: number;
  error: string | null;
  config: AudioConfig;
}

/** [Spitze L, RMS L, Spitze R, RMS R] */
export type MeterValues = [number, number, number, number];

export interface PollResult {
  playing: boolean;
  pos: number;
  meters: Record<string, MeterValues>;
  /** Größte Pegelreduktion des Kanal-Kompressors je Spur (dB) seit der letzten Abfrage */
  gr: Record<string, number>;
  /** Pegelreduktion der Rack-Module (dB), Schlüssel "Spur-ID/Modul-ID" */
  fx: Record<string, number>;
  /** Frisch gelernte Rauschbilder der DENOISER-Module (dB je Band), Schlüssel "Spur-ID/Modul-ID" */
  learn?: Record<string, number[]>;
  master: MeterValues;
  /** Pegelreduktion (dB) von Bus-Kompressor und Limiter seit der letzten Abfrage */
  masterGr: [number, number];
  input: MeterValues;
  /** Lautheits-Messblöcke seit der letzten Abfrage: hinter dem Limiter, am Master-Eingang (je LOUD_FIELDS Werte) */
  loud: [number[], number[]];
  /** Letzte Samples hinter dem Limiter (Mitte), nur wenn engine_scope an ist */
  scope: number[];
  xruns: number;
  recording: boolean;
  recSeconds: number;
  /** Ein Plugin wurde in seinem Editor verstellt: Zustand vor dem Speichern abholen */
  pluginsDirty: boolean;
  /** Module, deren Plugin nicht lädt: "Rack-ID/Modul-ID" → Grund */
  pluginErrors: Record<string, string>;
  error: string | null;
}

/** Ein gefundener Effekt (Plugin-Suche) */
export interface PluginEntry {
  format: 'vst3' | 'clap';
  path: string;
  id: string;
  name: string;
  vendor: string;
  version: string;
  /** Art laut Plugin, z. B. "Dynamics", "EQ", "reverb" */
  category: string;
  /** Instrument (spielt Noten, für Instrument-Spuren) statt Effekt */
  instrument?: boolean;
}

export interface PluginScan {
  plugins: PluginEntry[];
  failed: { path: string; error: string }[];
  dirs: string[];
}

export interface ClipSpec {
  buffer: string;
  start: number;
  offset: number;
  duration: number;
  gain: number;
  fadeIn: number;
  fadeOut: number;
  inShape: string;
  outShape: string;
}

/** Pegel eines Kanals, ändern sich ohne neuen Mix */
export interface Levels {
  /** Fader samt Mute/Solo, linear */
  gain: number;
  pan: number;
  /** Fader der Routing-Ordner, durch die die Spur läuft (wirkt nach Meter und Sends) */
  bus: number;
  /** Send A/B linear (0 = zu); PRE schon mit Mute/Solo verrechnet */
  sends: [number, number];
  pre: [boolean, boolean];
  /** Nur Returns: bekommt Signal (sonst klingt das Rack nur aus) */
  active: boolean;
  /** Mithören über den Kanalzug (MONITOR_CODE), nur die scharfe Spur */
  monitor: number;
}

export interface TrackSpec extends Levels {
  id: string;
  stereo: boolean;
  /** Routing-Ordner (Bus): eigener Kanalzug ohne Clips, Eingang = seine Spuren */
  folder?: boolean;
  /** Ausgang: id des Routing-Ordners, in dem die Spur steckt (null = Summe), wie outputOf */
  out?: string | null;
  clips: ClipSpec[];
  /** EQ und Kompressor */
  strip: NativeStrip;
  fx: FxUnit[];
  /** Instrument-Plugin der Spur (ein Modul, id "inst") */
  inst?: FxUnit[];
  /** Noten der MIDI-Clips auf der Zeitleiste (s), nur mit Instrument-Plugin */
  notes?: { t: number; d: number; p: number; v: number }[];
  /** Eingebauter KOLOSS: spielt live gespielte Tasten (die Clips kommen vorab gerechnet) */
  koloss?: KolossSpec;
}

/** KOLOSS einer Spur für die Engine */
export interface KolossSpec {
  params: KolossParams;
  bpm: number;
}

/** AUX-Return: wie eine Stereo-Spur ohne Clips und ohne Kanalzug, Eingang = Sends */
export type ReturnSpec = Omit<TrackSpec, 'strip'>;

export interface MixSpec {
  tracks: TrackSpec[];
  /** AUX-Returns, id "aux:0" / "aux:1" */
  returns: ReturnSpec[];
  masterGain: number;
}

export interface ParamSpec extends Levels {
  id: string;
}

/** Master-Sektion (MasterBus) samt MONO-Abhörschalter */
export interface MasterSpec extends Pick<MasterBus, 'input' | 'eq' | 'comp' | 'width' | 'limiter'> {
  fx: FxUnit[];
  mono: boolean;
  /** VERGLEICH: Pegel (dB) des unbearbeiteten Signals, null = aus */
  compare: number | null;
}

export const native = {
  hosts: () => invoke<HostInfo[]>('audio_hosts'),
  status: () => invoke<AudioStatus>('audio_status'),
  configure: (config: AudioConfig) => invoke<AudioStatus>('audio_configure', { config }),
  /** Aufnahme in die Engine laden (Kanäle hintereinander, f32) */
  upload: (id: string, buf: AudioBuffer) => {
    const ch = Math.min(2, buf.numberOfChannels);
    const data = new Float32Array(buf.length * ch);
    for (let c = 0; c < ch; c++) data.set(buf.getChannelData(c), c * buf.length);
    return invoke<void>('engine_upload', new Uint8Array(data.buffer), { headers: { 'x-id': id, 'x-channels': String(ch) } });
  },
  /** Rohdaten in die Engine laden (Kanäle hintereinander, f32), z. B. Automationstabellen */
  uploadRaw: (id: string, channels: number, data: Float32Array) =>
    invoke<void>('engine_upload', new Uint8Array(data.buffer, data.byteOffset, data.byteLength), { headers: { 'x-id': id, 'x-channels': String(channels) } }),
  /** Klang fürs Vorhören (Dateibrowser) laden; ersetzt den vorigen */
  previewLoad: (buf: AudioBuffer) => {
    const ch = Math.min(2, buf.numberOfChannels);
    const data = new Float32Array(buf.length * ch);
    for (let c = 0; c < ch; c++) data.set(buf.getChannelData(c), c * buf.length);
    return invoke<void>('engine_preview_load', new Uint8Array(data.buffer), { headers: { 'x-channels': String(ch) } });
  },
  /** loopLen/from in s (loopLen 0 = One-Shot); sync = bei laufendem Playback auf dem nächsten Schlag */
  previewPlay: (gain: number, loopLen: number, sync: boolean, from: number, bpm: number) =>
    invoke<void>('engine_preview_play', { gain, loopLen, sync, from, bpm }),
  previewStop: () => invoke<void>('engine_preview_stop'),
  previewGain: (gain: number) => invoke<void>('engine_preview_gain', { gain }),
  buffers: () => invoke<string[]>('engine_buffers'),
  dropBuffers: (keep: string[]) => invoke<void>('engine_drop_buffers', { keep }),
  mix: (spec: MixSpec) => invoke<void>('engine_mix', { spec }),
  params: (params: ParamSpec[], masterGain: number) => invoke<void>('engine_params', { params, masterGain }),
  strips: (strips: { id: string; strip: NativeStrip }[]) => invoke<void>('engine_strips', { strips }),
  fx: (id: string, units: FxUnit[]) => invoke<void>('engine_fx', { id, units }),
  master: (master: MasterSpec) => invoke<void>('engine_master', { master }),
  play: (from: number, loop: { start: number; end: number } | null) => invoke<void>('engine_play', { from, loopStart: loop?.start ?? null, loopEnd: loop?.end ?? null }),
  stop: () => invoke<void>('engine_stop'),
  metronome: (on: boolean, bpm: number, beats: number, countInUntil: number | null) => invoke<void>('engine_metronome', { on, bpm, beats, countInUntil }),
  poll: () => invoke<PollResult>('engine_poll'),
  /** Samples für die Spektrum-Anzeige mitschicken (nur solange die Konsole sie zeigt) */
  scope: (on: boolean) => invoke<void>('engine_scope', { on }),
  openMic: (channels: 1 | 2) => invoke<number>('engine_open_mic', { channels }),
  closeMic: () => invoke<void>('engine_close_mic'),
  /** punch: Aufnahmebereich für Auto Input (end Infinity = bis zum Stopp) */
  recStart: (from: number, loop: { start: number; end: number } | null, punch: { start: number; end: number }) =>
    invoke<void>('engine_rec_start', {
      from,
      loopStart: loop?.start ?? null,
      loopEnd: loop?.end ?? null,
      punchStart: punch.start,
      punchEnd: Number.isFinite(punch.end) ? punch.end : null,
    }),
  recPosition: () => invoke<number | null>('engine_rec_position'),
  recStop: () => invoke<ArrayBuffer>('engine_rec_stop'),
  /** Gefundene Plugins; rescan = Ordner neu durchsuchen, force = auch unveränderte Dateien neu öffnen */
  plugins: (rescan = false, force = false) => invoke<PluginScan>('plugins_list', { rescan, force }),
  /** Zustände der Plugins (Base64), Schlüssel "Rack-ID/Modul-ID"; all = false: nur verstellte */
  pluginStates: (all = false) => invoke<Record<string, string>>('engine_plugin_states', { all }),
  /** Export / Bounce offline rendern (Antwort siehe parseRender) */
  render: (spec: RenderSpec) => invoke<ArrayBuffer>('engine_render', { spec }),
  /** Fortschritt des laufenden Renderns 0 … 1, null = keins */
  renderProgress: () => invoke<number | null>('engine_render_progress'),
  /** Oberfläche eines Plugins in eigenem Fenster */
  pluginEditor: (key: string, title: string) => invoke<void>('engine_plugin_editor', { key, title }),
  /** Live gespielte Taste an das Instrument-Plugin einer Spur (vel 0 = loslassen) */
  note: (id: string, pitch: number, vel: number) => invoke<void>('engine_note', { id, pitch, vel }),
  koloss: (id: string, koloss: KolossSpec) => invoke<void>('engine_koloss', { id, koloss }),
  /** Dateibrowser: Startorte, Ordnerinhalt (Unterordner + Audiodateien), Datei als Bytes */
  filePlaces: () => invoke<{ name: string; path: string }[]>('files_places'),
  fileList: (path: string) => invoke<{ name: string; dir: boolean; size: number }[]>('files_list', { path }),
  fileRead: (path: string) => invoke<ArrayBuffer>('files_read', { path }),
};

/** Auftrag zum Offline-Rendern (src-tauri/src/audio/offline.rs) */
export interface RenderSpec {
  mix: MixSpec;
  /** Master-Sektion (Export); null = ohne (Bounce in Place) */
  master: MasterSpec | null;
  /** Zeitleisten-Position des ersten Samples (s) */
  start: number;
  /** Länge (s) */
  length: number;
  /** Kanal-ID → hochgeladene Automationstabelle (4 Kanäle: Pegel, Pan, Send A, Send B; ein Wert je AUTO_STEP) */
  auto: Record<string, string>;
  /** Bounce vor dem Fader */
  direct: boolean;
  bpm: number;
}

/** Abstand der Automationswerte in Samples (offline.rs AUTO_STEP) */
export const AUTO_STEP = 256;

/** Antwort von engine_render: Samplerate (f64), dann links und rechts (f32) */
export function parseRender(raw: ArrayBuffer): { sampleRate: number; channels: [Float32Array, Float32Array] } {
  const sampleRate = new DataView(raw).getFloat64(0, true);
  const frames = Math.floor((raw.byteLength - 8) / 8);
  // Ansichten statt Kopien (Versatz 8 ist durch 4 teilbar): spart bei langen Exporten Hunderte MB
  return { sampleRate, channels: [new Float32Array(raw, 8, frames), new Float32Array(raw, 8 + frames * 4, frames)] };
}

/** Antwort von engine_rec_stop zerlegen: Kopf (Kanäle, Überläufe, Start in s), dann Kanäle als f32 */
export function parseTake(raw: ArrayBuffer): { channels: Float32Array[]; start: number; overflows: number } | null {
  if (raw.byteLength < 16) return null;
  const v = new DataView(raw);
  const count = v.getUint32(0, true);
  const overflows = v.getUint32(4, true);
  const start = v.getFloat64(8, true);
  const frames = Math.floor((raw.byteLength - 16) / 4 / Math.max(1, count));
  const channels: Float32Array[] = [];
  for (let c = 0; c < count; c++) channels.push(new Float32Array(raw.slice(16 + c * frames * 4, 16 + (c + 1) * frames * 4)));
  return { channels, start, overflows };
}
