// AudioWorklet mit Bus-Kompressor und Limiter der Master-Sektion, den Dynamik-Modulen des
// FX-Racks (OPTO, FET, DE-ESSER, GATE, DENOISER, PITCH TUNE) und dem Kanalzug der Spuren (EQ + Kompressor, stripdsp.ts).
// Vite bündelt diese Datei samt masterdsp.ts, fxdsp.ts und stripdsp.ts zu einem eigenen Skript
// (siehe masterchain.ts, Import mit ?worker&url).
//
// Reglerwerte kommen beim Anlegen über processorOptions (wichtig für den Export: dort muss der
// erste Block schon stimmen) und danach per Nachricht. Bei report = true schickt der Prozessor
// etwa 30-mal pro Sekunde die Pegelreduktion für die Anzeige zurück.
import { BusCompDsp, LimiterDsp } from './masterdsp';
import { ChannelStripDsp } from './stripdsp';
import { DeEsserDsp, FetDsp, GateDsp, OptoDsp } from './fxdsp';
import { PitchTuneDsp } from './tunedsp';
import { DenoiseDsp } from './denoisedsp';
import { LoudnessDsp, MasterEqDsp, StereoDsp } from './masteringdsp';

declare const sampleRate: number;
declare function registerProcessor(name: string, ctor: unknown): void;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: unknown);
}

interface Options<P> {
  processorOptions: { params: P; report: boolean; readout?: 'max' | 'last' };
}

interface Dsp<P> {
  set(p: P): void;
  reset(): void;
  process(l: Float32Array, r: Float32Array, n: number): number;
  /** DENOISER: frisch gelerntes Rauschbild, geht als Array an die Oberfläche */
  takeLearned?(): number[] | null;
}

function makeProcessor<P>(create: () => Dsp<P>) {
  return class extends AudioWorkletProcessor {
    private dsp: Dsp<P>;
    private report: boolean;
    private last: boolean;
    private idle = true;
    private gr = 0;
    /** Zuletzt geschickter Wert: unverändert (meist 0, Kompressor aus) nicht erneut schicken */
    private sent = NaN;
    private count = 0;
    private every = Math.round(sampleRate / 30);
    /** false nach dispose (Nachricht null): process() meldet dann Ende, der Knoten wird freigegeben */
    private alive = true;

    constructor(options: Options<P>) {
      super(options);
      this.dsp = create();
      this.dsp.set(options.processorOptions.params);
      this.dsp.reset();
      this.report = options.processorOptions.report;
      this.last = options.processorOptions.readout === 'last';
      this.port.onmessage = (e: MessageEvent<P | null>) => {
        if (e.data === null) this.alive = false;
        else this.dsp.set(e.data);
      };
    }

    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
      if (!this.alive) return false;
      if (this.report && this.dsp.takeLearned) {
        const learned = this.dsp.takeLearned();
        if (learned) this.port.postMessage(learned);
      }
      const inp = inputs[0];
      const out = outputs[0];
      // Überbrückt: Eingang abgesteckt, nichts zu tun (kostet so gut wie keine Rechenzeit)
      if (!inp || inp.length === 0) {
        if (!this.idle) {
          this.idle = true;
          this.dsp.reset();
          if (this.report && this.sent !== 0) this.port.postMessage((this.sent = 0));
        }
        return true;
      }
      this.idle = false;
      const l = out[0];
      const r = out[1] ?? out[0];
      l.set(inp[0]);
      if (r !== l) r.set(inp[1] ?? inp[0]);
      const gr = this.dsp.process(l, r, l.length);
      if (this.report) {
        if (this.last || gr > this.gr) this.gr = gr;
        this.count += l.length;
        if (this.count >= this.every) {
          // 12 Spuren schickten sonst ~360 Nachrichten pro Sekunde auf den Hauptthread, auch in Ruhe
          if (this.gr !== this.sent) this.port.postMessage((this.sent = this.gr));
          this.gr = 0;
          this.count = 0;
        }
      }
      return true;
    }
  };
}

registerProcessor('bus-comp', makeProcessor(() => new BusCompDsp(sampleRate)));
registerProcessor('bus-limiter', makeProcessor(() => new LimiterDsp(sampleRate)));
registerProcessor('fx-opto', makeProcessor(() => new OptoDsp(sampleRate)));
registerProcessor('fx-fet', makeProcessor(() => new FetDsp(sampleRate)));
registerProcessor('fx-deess', makeProcessor(() => new DeEsserDsp(sampleRate)));
registerProcessor('fx-tune', makeProcessor(() => new PitchTuneDsp(sampleRate)));
registerProcessor('fx-denoise', makeProcessor(() => new DenoiseDsp(sampleRate)));
registerProcessor('fx-gate', makeProcessor(() => new GateDsp(sampleRate)));
registerProcessor('ch-strip', makeProcessor(() => new ChannelStripDsp(sampleRate)));
registerProcessor('master-eq', makeProcessor(() => new MasterEqDsp(sampleRate)));
registerProcessor('master-stereo', makeProcessor(() => new StereoDsp(sampleRate)));

/**
 * Lautheitsmessung: misst, ohne etwas auszugeben, und schickt fertige 100-ms-Blöcke
 * (Float64Array, je LOUD_FIELDS Werte) an die Oberfläche. Nachrichten: 'reset' = neu anfangen,
 * 'run' / 'pause' = messen bzw. ruhen (gemessen wird nur bei laufendem Transport, die Oberfläche
 * wertet sonst nichts aus; spart auf dem Handy dauerhaft Rechenzeit).
 */
class LoudnessProcessor extends AudioWorkletProcessor {
  private dsp = new LoudnessDsp(sampleRate);
  private alive = true;
  private running = false;
  private silence = new Float32Array(128);

  constructor(options?: unknown) {
    super(options);
    this.port.onmessage = (e: MessageEvent<string | null>) => {
      if (e.data === null) this.alive = false;
      else if (e.data === 'reset') this.dsp.reset();
      else if (e.data === 'run') this.running = true;
      else if (e.data === 'pause') this.running = false;
    };
  }

  process(inputs: Float32Array[][]): boolean {
    if (!this.alive) return false;
    if (!this.running) return true;
    const inp = inputs[0];
    let l: Float32Array;
    let r: Float32Array;
    if (!inp || inp.length === 0) {
      // Nichts angeschlossen: als Stille messen
      l = r = this.silence;
    } else {
      l = inp[0];
      r = inp[1] ?? inp[0];
    }
    this.dsp.process(l, r, l.length);
    const blocks = this.dsp.take();
    if (blocks.length) this.port.postMessage(Float64Array.from(blocks));
    return true;
  }
}
registerProcessor('loudness', LoudnessProcessor);
