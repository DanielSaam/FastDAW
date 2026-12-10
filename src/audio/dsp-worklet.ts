// AudioWorklet mit Bus-Kompressor und Limiter der Master-Sektion, den Dynamik-Modulen des
// FX-Racks (OPTO, FET, DE-ESSER, GATE, PITCH TUNE) und dem Kanalzug der Spuren (EQ + Kompressor, stripdsp.ts).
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
}

function makeProcessor<P>(create: () => Dsp<P>) {
  return class extends AudioWorkletProcessor {
    private dsp: Dsp<P>;
    private report: boolean;
    private last: boolean;
    private idle = true;
    private gr = 0;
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
      const inp = inputs[0];
      const out = outputs[0];
      // Überbrückt: Eingang abgesteckt, nichts zu tun (kostet so gut wie keine Rechenzeit)
      if (!inp || inp.length === 0) {
        if (!this.idle) {
          this.idle = true;
          this.dsp.reset();
          if (this.report) this.port.postMessage(0);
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
          this.port.postMessage(this.gr);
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
registerProcessor('fx-gate', makeProcessor(() => new GateDsp(sampleRate)));
registerProcessor('ch-strip', makeProcessor(() => new ChannelStripDsp(sampleRate)));
