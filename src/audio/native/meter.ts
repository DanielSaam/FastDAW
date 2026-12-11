// Nachbau eines AnalyserNode für Meter, deren Werte von außen kommen (native Engine, Konsolenfenster).

/** Ersetzt einen AnalyserNode für die Meter der Oberfläche (readPeak, VU-RMS) */
export class NativeMeter {
  readonly fftSize = 2048;
  peak = 0;
  rms = 0;
  readonly context: { readonly currentTime: number; readonly sampleRate: number };

  constructor(sampleRate: number) {
    this.context = {
      get currentTime() {
        return performance.now() / 1000;
      },
      sampleRate,
    };
  }

  set(peak: number, rms: number): void {
    this.peak = peak;
    this.rms = rms;
  }

  /** Ein Block, dessen Spitze und RMS den gemessenen Werten entsprechen */
  getFloatTimeDomainData(a: Float32Array): void {
    const n = a.length;
    if (!n) return;
    const { peak, rms } = this;
    const rest = n > 1 ? Math.min(peak, Math.sqrt(Math.max(0, (n * rms * rms - peak * peak) / (n - 1)))) : peak;
    a.fill(rest);
    a[n - 1] = peak;
  }
}
