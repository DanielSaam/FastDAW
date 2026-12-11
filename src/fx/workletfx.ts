// Gemeinsame Audio-Kette für Effekte, die im DSP-Worklet rechnen (OPTO, FET, DE-ESSER, GATE).
//
//   in ─ AudioWorkletNode ─ out        (solange der Worklet noch lädt: in ─ out)
//
// Die Reglerwerte gehen beim Anlegen über processorOptions mit (der erste Block beim Export muss
// schon stimmen) und danach per Nachricht. Live meldet der Prozessor etwa 30-mal pro Sekunde die
// Pegelreduktion zurück; das Rack-Fenster zeigt sie auf dem Meter der Frontplatte.
import { whenDspReady } from '../audio/dspstate';
import type { FxProcessor } from './types';

export class WorkletFx implements FxProcessor {
  readonly input: GainNode;
  readonly output: GainNode;
  /** Zuletzt gemeldete Pegelreduktion in dB */
  reduction = 0;
  /** DENOISER: gelerntes Rauschbild, bis die Oberfläche es abholt */
  private learned: number[] | null = null;
  private node: AudioWorkletNode | null = null;
  private params: object = {};
  private key = '';
  private report: boolean;
  private ready = false;
  private applied = false;
  private disposed = false;

  /**
   * channels = 1: rechnet einkanalig (Kanalzug einer Mono-Spur).
   * readout = 'last': der Prozessor meldet den letzten Wert statt des größten (Notenanzeige).
   */
  constructor(
    private ctx: BaseAudioContext,
    private name: string,
    private channels: 1 | 2 = 2,
    private readout: 'max' | 'last' = 'max',
  ) {
    this.input = ctx.createGain();
    this.output = ctx.createGain();
    this.input.connect(this.output);
    // Beim Export (offline) will niemand ein Meter sehen
    this.report = typeof OfflineAudioContext === 'undefined' || !(ctx instanceof OfflineAudioContext);
    whenDspReady(ctx, () => {
      this.ready = true;
      this.attach();
    });
  }

  /** Knoten erst anlegen, wenn Worklet geladen und die ersten Reglerwerte da sind (Export!) */
  private attach(): void {
    if (this.node || !this.ready || !this.applied || this.disposed) return;
    const n = new AudioWorkletNode(this.ctx, this.name, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [this.channels],
      channelCount: this.channels,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers',
      processorOptions: { params: this.params, report: this.report, readout: this.readout },
    });
    if (this.report)
      n.port.onmessage = (e: MessageEvent<number | number[]>) => {
        if (typeof e.data === 'number') this.reduction = e.data;
        else this.learned = e.data;
      };
    this.key = JSON.stringify(this.params);
    this.input.disconnect();
    this.input.connect(n).connect(this.output);
    this.node = n;
  }

  takeLearned(): number[] | null {
    const l = this.learned;
    this.learned = null;
    return l;
  }

  /** Prozessor beenden: Er meldet sonst "weiter rechnen" und liefe ohne Verbindung ewig mit. */
  dispose(): void {
    this.disposed = true;
    this.input.disconnect();
    if (!this.node) return;
    this.node.port.onmessage = null;
    this.node.port.postMessage(null);
    this.node.disconnect();
    this.node = null;
  }

  apply(p: object): void {
    this.params = { ...p };
    this.applied = true;
    if (!this.node) {
      this.attach();
      return;
    }
    const key = JSON.stringify(this.params);
    if (key === this.key) return;
    this.key = key;
    this.node.port.postMessage(this.params);
  }
}
