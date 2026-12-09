// WAV-Dateien für die Tests erzeugen und exportierte WAVs auswerten (Node-Seite).

export interface Tone {
  /** Länge in Sekunden */
  seconds: number;
  /** Frequenz in Hz (0 = Rauschen) */
  freq: number;
  /** Spitzenpegel linear (0..1) */
  amp?: number;
  channels?: 1 | 2;
  sampleRate?: number;
  /** Rhythmische Hüllkurve: Achtel-Impulse bei diesem Tempo (sonst Dauerton) */
  pulseBpm?: number;
}

/** 16-Bit-PCM-WAV mit Sinus (oder Rauschen), sanft ein- und ausgeblendet. */
export function makeWav(t: Tone): Buffer {
  const sr = t.sampleRate ?? 48000;
  const ch = t.channels ?? 1;
  const n = Math.round(t.seconds * sr);
  const amp = t.amp ?? 0.5;
  const data = Buffer.alloc(n * ch * 2);
  let seed = 12345;
  const ramp = Math.round(0.005 * sr);
  for (let i = 0; i < n; i++) {
    let env = Math.min(1, i / ramp, (n - 1 - i) / ramp);
    if (t.pulseBpm) {
      const eighth = 30 / t.pulseBpm;
      const ph = (i / sr) % eighth;
      env *= Math.exp(-ph * 12);
    }
    for (let c = 0; c < ch; c++) {
      let v: number;
      if (t.freq > 0) v = Math.sin((2 * Math.PI * t.freq * (c ? 1.01 : 1) * i) / sr);
      else {
        seed = (seed * 16807) % 2147483647;
        v = (seed / 2147483647) * 2 - 1;
      }
      const s = Math.max(-1, Math.min(1, v * amp * env));
      data.writeInt16LE(Math.round(s * 32767), (i * ch + c) * 2);
    }
  }
  return Buffer.concat([wavHeader(data.length, sr, ch, 16, 1), data]);
}

function wavHeader(bytes: number, sr: number, ch: number, bits: number, format: number): Buffer {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + bytes, 4);
  h.write('WAVE', 8);
  h.write('fmt ', 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(format, 20);
  h.writeUInt16LE(ch, 22);
  h.writeUInt32LE(sr, 24);
  h.writeUInt32LE((sr * ch * bits) / 8, 28);
  h.writeUInt16LE((ch * bits) / 8, 32);
  h.writeUInt16LE(bits, 34);
  h.write('data', 36);
  h.writeUInt32LE(bytes, 40);
  return h;
}

export interface Wav {
  sampleRate: number;
  channels: Float32Array[];
  duration: number;
}

/** Liest PCM (16/24 Bit) und Float32-WAVs. */
export function parseWav(buf: Buffer): Wav {
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') throw new Error('Keine WAV-Datei');
  let pos = 12;
  let fmt: { format: number; ch: number; sr: number; bits: number } | null = null;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('ascii', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    const body = pos + 8;
    if (id === 'fmt ') {
      fmt = { format: buf.readUInt16LE(body), ch: buf.readUInt16LE(body + 2), sr: buf.readUInt32LE(body + 4), bits: buf.readUInt16LE(body + 14) };
    } else if (id === 'data') {
      if (!fmt) throw new Error('data vor fmt');
      const bps = fmt.bits / 8;
      const frames = Math.floor(Math.min(size, buf.length - body) / (bps * fmt.ch));
      const channels = Array.from({ length: fmt.ch }, () => new Float32Array(frames));
      for (let i = 0; i < frames; i++) {
        for (let c = 0; c < fmt.ch; c++) {
          const o = body + (i * fmt.ch + c) * bps;
          let v: number;
          if (fmt.format === 3) v = buf.readFloatLE(o);
          else if (fmt.bits === 16) v = buf.readInt16LE(o) / 32768;
          else if (fmt.bits === 24) v = buf.readIntLE(o, 3) / 8388608;
          else throw new Error(`${fmt.bits} Bit nicht unterstützt`);
          channels[c][i] = v;
        }
      }
      return { sampleRate: fmt.sr, channels, duration: frames / fmt.sr };
    }
    pos = body + size + (size & 1);
  }
  throw new Error('Kein data-Chunk');
}

export interface Level {
  peak: number;
  rms: number;
  peakDb: number;
  rmsDb: number;
  /** Anzahl Samples mit |x| >= 0.999 (Clipping) */
  clipped: number;
  /** NaN/Infinity im Signal */
  invalid: number;
}

const db = (x: number) => (x > 0 ? 20 * Math.log10(x) : -Infinity);

/** Pegel über alle Kanäle im Zeitbereich [from, to) in Sekunden. */
export function level(w: Wav, from = 0, to = w.duration, channel?: number): Level {
  const a = Math.max(0, Math.floor(from * w.sampleRate));
  const b = Math.min(w.channels[0].length, Math.floor(to * w.sampleRate));
  let peak = 0, sum = 0, n = 0, clipped = 0, invalid = 0;
  const chans = channel === undefined ? w.channels : [w.channels[channel]];
  for (const d of chans) {
    for (let i = a; i < b; i++) {
      const v = d[i];
      if (!Number.isFinite(v)) {
        invalid++;
        continue;
      }
      const x = Math.abs(v);
      if (x > peak) peak = x;
      if (x >= 0.999) clipped++;
      sum += v * v;
      n++;
    }
  }
  const rms = n ? Math.sqrt(sum / n) : 0;
  return { peak, rms, peakDb: db(peak), rmsDb: db(rms), clipped, invalid };
}

/** Dominante Frequenz per Nulldurchgängen (für reine Sinustöne ausreichend genau). */
export function zeroCrossFreq(w: Wav, from: number, to: number, channel = 0): number {
  const d = w.channels[channel];
  const a = Math.floor(from * w.sampleRate), b = Math.min(d.length, Math.floor(to * w.sampleRate));
  let n = 0;
  for (let i = a + 1; i < b; i++) if (d[i - 1] < 0 && d[i] >= 0) n++;
  return n / ((b - a) / w.sampleRate);
}
