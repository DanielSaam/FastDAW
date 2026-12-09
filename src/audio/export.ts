// Mixdown: rendert die Session offline (schneller als Echtzeit) und kodiert sie als 16-Bit-WAV.
import { AUX_COUNT, mixTail, returnActive, sendLive } from '../aux';
import { ChannelSends, ReturnChain } from './auxbus';
import { CompChain, wireDynamics } from './compchain';
import { EqChain } from './eqchain';
import { FxRack } from './fxrack';
import { MasterChain, loadMasterDsp } from './masterchain';
import { AUTO_PARAMS, SEND_PARAMS, audibleStatic, audioValue, autoOn, staticValue } from '../automation';
import { clipVoice } from './clipgain';
import { clipGainDb, trackFades } from '../fades';
import { type Project, projectLength } from '../model';
import { scheduleLane } from './automation';

export async function renderMix(p: Project, buffers: Map<string, AudioBuffer>, sampleRate: number): Promise<AudioBuffer> {
  const length = Math.max(1, Math.ceil((projectLength(p) + 0.5 + mixTail(p)) * sampleRate));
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
  for (const t of p.tracks) {
    if (!audibleStatic(p, t)) continue;
    const fader = ctx.createGain();
    const pan = ctx.createStereoPanner();
    // Mute-Automation sitzt wie live vor Fader und PRE-Abgriff
    const amute = ctx.createGain();
    amute.connect(fader).connect(pan).connect(master);
    // Sends wie live; automatisierte Sends bleiben eingesteckt, solange ihre Linie irgendwo offen ist.
    // Stumme Kanäle sind oben schon aussortiert, der PRE-Abgriff braucht hier kein eigenes Mute.
    const sends = new ChannelSends(ctx, amute, pan, returns.map((r) => r.input));
    sends.apply(t.sends, false, {
      level: SEND_PARAMS.map((sp) => autoOn(t, sp)),
      open: SEND_PARAMS.map((_, i) => sendLive(t, i)),
    });
    // Automation (READ, TOUCH, …) sample-genau ab Zeit 0, sonst die statischen Werte
    const targets = { volume: fader.gain, pan: pan.pan, mute: amute.gain, sendA: sends.param(0), sendB: sends.param(1) };
    for (const param of AUTO_PARAMS) {
      if (autoOn(t, param)) scheduleLane(targets[param], t.auto[param], param, 0, 0, Infinity);
      else targets[param].value = audioValue(param, param === 'mute' ? 0 : staticValue(t, param));
    }
    // Gleiche EQ-, Kompressor- und FX-Kette wie live, damit der Bounce genauso klingt
    const input = ctx.createGain();
    const eq = new EqChain(ctx, t.eq);
    const comp = new CompChain(ctx, t.comp);
    const fx = new FxRack(ctx, t.fx);
    wireDynamics(input, eq, comp, t.comp.preEq, fx.input);
    fx.setTempo(p.bpm);
    fx.output.connect(amute);
    const fades = trackFades(t.clips);
    for (const c of t.clips) {
      const buf = buffers.get(c.bufferId);
      if (!buf) continue;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      // Fades, Crossfades und Clip-Gain wie live
      src.connect(clipVoice(ctx, input, fades.get(c.id)!, c.duration, clipGainDb(c), c.start, 0, c.duration).input);
      src.start(c.start, c.offset, c.duration);
    }
  }
  return ctx.startRendering();
}

export function encodeWav(buf: Pick<AudioBuffer, 'numberOfChannels' | 'length' | 'sampleRate' | 'getChannelData'>): Blob {
  const ch = buf.numberOfChannels;
  const len = buf.length;
  const bytes = 44 + len * ch * 2;
  const view = new DataView(new ArrayBuffer(bytes));
  const str = (o: number, s: string) => [...s].forEach((c, i) => view.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF');
  view.setUint32(4, bytes - 8, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, ch, true);
  view.setUint32(24, buf.sampleRate, true);
  view.setUint32(28, buf.sampleRate * ch * 2, true);
  view.setUint16(32, ch * 2, true);
  view.setUint16(34, 16, true);
  str(36, 'data');
  view.setUint32(40, len * ch * 2, true);
  const data = Array.from({ length: ch }, (_, i) => buf.getChannelData(i));
  let o = 44;
  for (let i = 0; i < len; i++) {
    for (let c = 0; c < ch; c++) {
      const s = Math.max(-1, Math.min(1, data[c][i]));
      view.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      o += 2;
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
