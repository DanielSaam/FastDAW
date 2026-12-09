// Mixdown: rendert die Session offline (schneller als Echtzeit) und kodiert sie als WAV
// (16 Bit mit Dither, 24 Bit oder 32 Bit Float).
import { AUX_COUNT, mixTail, returnActive, sendLive } from '../aux';
import { ChannelSends, ReturnChain } from './auxbus';
import { CompChain, wireDynamics } from './compchain';
import { EqChain } from './eqchain';
import { FxRack } from './fxrack';
import { MasterChain, loadMasterDsp } from './masterchain';
import { AUTO_PARAMS, SEND_PARAMS, audibleStatic, audioValue, autoOn, staticValue } from '../automation';
import { clipVoice } from './clipgain';
import { clipGainDb, trackFades } from '../fades';
import { type Project, type Track, isBus, nestDepth, outputOf, projectLength } from '../model';
import { rackTail } from '../fx/registry';
import { scheduleLane } from './automation';
import { TrackPanner, channelInput } from './panner';
import { masterLatency, planPdc, trackLatency } from './pdc';

/**
 * Fader-Sektion einer Spur wie live: Mute-Automation, Fader, Pan bzw. Balance und (mit returns)
 * die AUX-Sends. Automation läuft sample-genau; `from` ist die Timeline-Position bei Kontextzeit 0.
 * Liefert den Eingang (hinter dem FX-Rack).
 */
function postFader(ctx: BaseAudioContext, t: Track, dest: AudioNode, from: number, returns: AudioNode[] | null): AudioNode {
  const fader = ctx.createGain();
  const pan = new TrackPanner(ctx, t.stereo);
  // Mute-Automation sitzt wie live vor Fader und PRE-Abgriff
  const amute = ctx.createGain();
  amute.connect(fader).connect(pan.input);
  pan.output.connect(dest);
  // Sends wie live; automatisierte Sends bleiben eingesteckt, solange ihre Linie irgendwo offen ist.
  // Stumme Kanäle sind vorher aussortiert, der PRE-Abgriff braucht hier kein eigenes Mute.
  const sends = returns ? new ChannelSends(ctx, amute, pan.output, returns) : null;
  sends?.apply(t.sends, false, {
    level: SEND_PARAMS.map((sp) => autoOn(t, sp)),
    open: SEND_PARAMS.map((_, i) => sendLive(t, i)),
  });
  const targets: Partial<Record<(typeof AUTO_PARAMS)[number], AudioParam>> = { volume: fader.gain, pan: pan.param, mute: amute.gain };
  if (sends) {
    targets.sendA = sends.param(0);
    targets.sendB = sends.param(1);
  }
  // Automation (READ, TOUCH, …) ab `from`, sonst die statischen Werte
  for (const param of AUTO_PARAMS) {
    const target = targets[param];
    if (!target) continue;
    if (autoOn(t, param)) scheduleLane(target, t.auto[param], param, 0, from, Infinity);
    else target.value = audioValue(param, param === 'mute' ? 0 : staticValue(t, param));
  }
  return amute;
}

/**
 * Clips und Kanalkette einer Spur (Eingang mono/stereo, EQ, Kompressor, FX-Rack) bis vor den
 * Fader, in `out`. Clips ab Timeline-Position `from` liegen bei Kontextzeit 0.
 */
function trackSource(ctx: BaseAudioContext, p: Project, t: Track, buffers: Map<string, AudioBuffer>, out: AudioNode, from: number, pdc = 0): void {
  const input = channelChain(ctx, p, t, out, pdc);
  const fades = trackFades(t.clips);
  for (const c of t.clips) {
    const buf = buffers.get(c.bufferId);
    if (!buf) continue;
    // Nur der Teil ab `from`
    const end = c.start + c.duration;
    const skip = Math.max(0, from - c.start);
    if (end <= c.start + skip) continue;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const when = Math.max(0, c.start - from);
    // Fades, Crossfades und Clip-Gain wie live
    src.connect(clipVoice(ctx, input, fades.get(c.id)!, c.duration, clipGainDb(c), when, skip, end - c.start - skip).input);
    src.start(when, c.offset + skip, end - c.start - skip);
  }
}

/**
 * Kanalkette (Eingang mono/stereo, EQ, Kompressor, FX-Rack) bis vor den Fader, in `out`. Gleiche
 * Kette wie live, damit Bounce und Export genauso klingen. pdc = Laufzeitausgleich in Samples
 * (wie live zwischen Rack und Fader). Liefert den Eingang.
 */
function channelChain(ctx: BaseAudioContext, p: Project, t: Track, out: AudioNode, pdc = 0): AudioNode {
  const input = channelInput(ctx, t.stereo);
  const eq = new EqChain(ctx, t.eq);
  const comp = new CompChain(ctx, t.comp, t.stereo ? 2 : 1);
  const fx = new FxRack(ctx, t.fx);
  wireDynamics(input, eq, comp, t.comp.preEq, fx.input);
  fx.setTempo(p.bpm);
  if (pdc > 0) {
    const d = ctx.createDelay(Math.max(1, pdc / ctx.sampleRate + 0.01));
    d.delayTime.value = pdc / ctx.sampleRate;
    fx.output.connect(d).connect(out);
  } else fx.output.connect(out);
  return input;
}

/** Bereich einer Spur, den Bounce in Place rendert: erster bis letzter Clip. */
export function trackSpan(t: Pick<Track, 'clips'>): { start: number; end: number } | null {
  if (!t.clips.length) return null;
  let start = Infinity, end = 0;
  for (const c of t.clips) {
    start = Math.min(start, c.start);
    end = Math.max(end, c.start + c.duration);
  }
  return { start, end };
}

export interface BounceOptions {
  /** true: mit Fader, Pan/Balance und deren Automation; false: direkt hinter dem FX-Rack */
  postFader: boolean;
}

export interface BounceResult {
  buffer: AudioBuffer;
  /** Timeline-Position des ersten Samples */
  start: number;
}

/**
 * Bounce in Place: rendert eine Spur offline mit Clip-Gain, Fades, EQ, Kompressor und FX-Rack,
 * auf Wunsch auch Fader und Pan samt Automation. Sends und Master gehören nicht dazu. Der
 * Ausklang der Effekte (Hall, Echo) wird angehängt. Ein Mono-Ergebnis (beide Seiten gleich)
 * wird als einkanaliger Buffer geliefert, das spart Speicher.
 */
export async function renderTrack(p: Project, t: Track, buffers: Map<string, AudioBuffer>, sampleRate: number, opts: BounceOptions): Promise<BounceResult | null> {
  const span = trackSpan(t);
  if (!span) return null;
  const tail = rackTail(t.fx, p.bpm);
  // Laufzeit des eigenen Racks: mitrendern und vorn abschneiden, damit der Bounce genau auf dem
  // Original liegt (das neue Audio läuft ja ohne die Module)
  const lat = trackLatency(t);
  const length = Math.max(1, Math.ceil((span.end - span.start + tail) * sampleRate) + lat);
  const ctx = new OfflineAudioContext(2, length, sampleRate);
  // Dynamik-Module im Rack (OPTO, FET, DE-ESSER, GATE) rechnen im DSP-Worklet: ohne ihn liefen sie
  // im Bounce einfach durch, und das Ergebnis klänge anders als die Wiedergabe
  await loadMasterDsp(ctx);
  const out = opts.postFader ? postFader(ctx, t, ctx.destination, span.start, null) : ctx.destination;
  trackSource(ctx, p, t, buffers, out, span.start);
  const rendered = dropHead(await ctx.startRendering(), lat);
  return { buffer: compact(rendered, Math.ceil((span.end - span.start) * sampleRate)), start: span.start };
}

/** Sind beide Seiten gleich (z. B. Mono-Spur pre Fader ohne Stereo-Effekt), reicht ein Kanal. */
export function isDualMono(chans: readonly Float32Array[]): boolean {
  if (chans.length < 2) return true;
  const [l, r] = chans;
  for (let i = 0; i < l.length; i++) if (Math.abs(l[i] - r[i]) > 1e-6) return false;
  return true;
}

/** Länge ohne die Stille am Ende des Ausklangs (nie kürzer als `keep` Samples). */
export function tailLength(chans: readonly Float32Array[], keep: number, silent = 1e-5): number {
  const len = chans[0]?.length ?? 0;
  let last = Math.min(keep, len);
  for (const d of chans) {
    for (let i = len - 1; i >= last; i--) {
      if (Math.abs(d[i]) > silent) {
        last = i + 1;
        break;
      }
    }
  }
  return Math.max(1, last);
}

/** Ergebnis eines Bounce verdichten: Mono, wenn beide Seiten gleich sind, Stille am Ende weg. */
function compact(buf: AudioBuffer, keep: number): AudioBuffer {
  let chans = Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c));
  if (isDualMono(chans)) chans = chans.slice(0, 1);
  const length = tailLength(chans, keep);
  if (length === buf.length && chans.length === buf.numberOfChannels) return buf;
  const out = new AudioBuffer({ length, numberOfChannels: chans.length, sampleRate: buf.sampleRate });
  chans.forEach((d, c) => out.copyToChannel(d.subarray(0, length), c));
  return out;
}

/** Die ersten `frames` Samples weglassen (Laufzeit, die mitgerendert wurde). */
function dropHead(buf: AudioBuffer, frames: number): AudioBuffer {
  if (frames <= 0) return buf;
  const length = Math.max(1, buf.length - frames);
  const out = new AudioBuffer({ length, numberOfChannels: buf.numberOfChannels, sampleRate: buf.sampleRate });
  for (let c = 0; c < buf.numberOfChannels; c++) out.copyToChannel(buf.getChannelData(c).subarray(frames, frames + length), c);
  return out;
}

export async function renderMix(p: Project, buffers: Map<string, AudioBuffer>, sampleRate: number): Promise<AudioBuffer> {
  // Laufzeitausgleich wie live; die gesamte Laufzeit wird mitgerendert und vorn abgeschnitten,
  // damit der Mix genau bei 0 beginnt
  const active = p.tracks.filter((t) => !t.hidden && (t.kind !== 'folder' || isBus(t)));
  const pdc = planPdc(p, active);
  const lat = pdc.max + masterLatency(p, sampleRate);
  const length = Math.max(1, Math.ceil((projectLength(p) + 0.5 + mixTail(p)) * sampleRate)) + lat;
  const ctx = new OfflineAudioContext(2, length, sampleRate);
  // Gleiche Master-Sektion wie live (Bus-Kompressor, Rack, Breite, Fader, Limiter); MONO ist nur Abhöre
  const bus = new MasterChain(ctx, p.master, p.masterDb, false);
  if (await loadMasterDsp(ctx)) bus.attachDsp();
  bus.output.connect(ctx.destination);
  bus.rack.setTempo(p.bpm);
  const master = bus.input;
  // AUX-Returns wie live: Hall und Echo münden vor dem Bus-Kompressor in die Summe
  const returns = Array.from({ length: AUX_COUNT }, (_, i) => {
    const r = new ReturnChain(ctx, p.returns[i], returnActive(p.tracks, p.returns, i), p.bpm);
    r.output.connect(master);
    return r;
  });
  const sends = returns.map((r) => r.input);
  // Routing-Ordner wie live: eigener Kanalzug (EQ, DYN, FX, Fader, Sends), die Spuren laufen hinein
  const busIn = new Map<string, AudioNode>();
  // Äußere zuerst: ein Routing-Ordner im Routing-Ordner läuft in den äußeren
  const buses = p.tracks.filter((f) => isBus(f) && audibleStatic(p, f)).sort((a, b) => nestDepth(p.tracks, a) - nestDepth(p.tracks, b));
  for (const f of buses) {
    const out = outputOf(p, f);
    const dest = out !== null ? busIn.get(out) : master;
    if (!dest) continue;
    busIn.set(f.id, channelChain(ctx, p, f, postFader(ctx, f, dest, 0, sends)));
  }
  for (const t of p.tracks) {
    if (t.kind === 'folder' || !audibleStatic(p, t)) continue;
    const bus = outputOf(p, t);
    // Ordner stumm (bzw. nicht hörbar): dann ist es auch die Spur, siehe audibleStatic
    const dest = bus !== null ? busIn.get(bus) : master;
    if (!dest) continue;
    const out = postFader(ctx, t, dest, 0, sends);
    trackSource(ctx, p, t, buffers, out, 0, pdc.delays.get(t.id) ?? 0);
  }
  return dropHead(await ctx.startRendering(), lat);
}

/** Exportformat: 16 Bit (mit Dither), 24 Bit oder 32 Bit Gleitkomma */
export type WavBits = 16 | 24 | 32;
export const WAV_FORMATS: { bits: WavBits; label: string }[] = [
  { bits: 16, label: '16 Bit (Dither)' },
  { bits: 24, label: '24 Bit' },
  { bits: 32, label: '32 Bit Float' },
];

export interface WavOptions {
  bits?: WavBits;
  /** Zufallsquelle 0 … 1 für den Dither (Tests); Standard Math.random */
  random?: () => number;
}

/**
 * WAV-Datei aus einem gerenderten Mix. 16 Bit bekommt TPDF-Dither (Dreiecksrauschen, ±1 LSB):
 * Leise Ausklänge zerfallen dann in gleichmäßiges Rauschen statt in verzerrte Stufen. 24 Bit
 * braucht das nicht (Rauschteppich -144 dB), 32 Bit Float speichert den Mix verlustfrei.
 */
export function encodeWav(buf: Pick<AudioBuffer, 'numberOfChannels' | 'length' | 'sampleRate' | 'getChannelData'>, opts: WavOptions = {}): Blob {
  const bits = opts.bits ?? 16;
  const rnd = opts.random ?? Math.random;
  const float = bits === 32;
  const ch = buf.numberOfChannels;
  const len = buf.length;
  const bps = bits / 8;
  const dataBytes = len * ch * bps;
  // Gleitkomma: fmt mit cbSize und ein fact-Chunk, wie es die Spezifikation verlangt
  const fmtSize = float ? 18 : 16;
  const header = 12 + 8 + fmtSize + (float ? 12 : 0) + 8;
  const view = new DataView(new ArrayBuffer(header + dataBytes));
  const str = (o: number, s: string) => [...s].forEach((c, i) => view.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF');
  view.setUint32(4, header + dataBytes - 8, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  view.setUint32(16, fmtSize, true);
  view.setUint16(20, float ? 3 : 1, true); // 3 = IEEE-Float, 1 = PCM
  view.setUint16(22, ch, true);
  view.setUint32(24, buf.sampleRate, true);
  view.setUint32(28, buf.sampleRate * ch * bps, true);
  view.setUint16(32, ch * bps, true);
  view.setUint16(34, bits, true);
  let o = 36;
  if (float) {
    view.setUint16(36, 0, true);
    str(38, 'fact');
    view.setUint32(42, 4, true);
    view.setUint32(46, len, true);
    o = 50;
  }
  str(o, 'data');
  view.setUint32(o + 4, dataBytes, true);
  o += 8;
  const data = Array.from({ length: ch }, (_, i) => buf.getChannelData(i));
  for (let i = 0; i < len; i++) {
    for (let c = 0; c < ch; c++) {
      const x = data[c][i];
      const s = Number.isFinite(x) ? x : 0;
      if (float) view.setFloat32(o, s, true);
      else if (bits === 24) {
        const v = Math.max(-8388608, Math.min(8388607, Math.round(s * 8388607)));
        view.setUint8(o, v & 0xff);
        view.setUint8(o + 1, (v >> 8) & 0xff);
        view.setUint8(o + 2, (v >> 16) & 0xff);
      } else {
        const v = Math.round(s * 32767 + (rnd() - rnd()));
        view.setInt16(o, Math.max(-32768, Math.min(32767, v)), true);
      }
      o += bps;
    }
  }
  return new Blob([view], { type: 'audio/wav' });
}

export function download(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
