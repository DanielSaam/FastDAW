// Takt für den Scheduler der Engine. Läuft in einem Web Worker, weil Timer im Haupt-Thread
// warten, solange die Oberfläche rechnet (Speichern, Undo-Schnappschuss, Mixer-Aufbau), und weil
// Chrome sie bei verdecktem Tab auf etwa einen pro Sekunde drosselt. Beides ließ Metronom-Klicks
// ausfallen und Loop-Durchläufe zu spät planen. Ohne Worker (Tests) springt setInterval ein.

const SOURCE = `let id = null;
onmessage = (e) => {
  if (id !== null) clearInterval(id);
  id = e.data > 0 ? setInterval(() => postMessage(0), e.data) : null;
};`;

export class Ticker {
  private worker: Worker | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private fn: (() => void) | null = null;

  constructor() {
    if (typeof Worker === 'undefined' || typeof URL.createObjectURL !== 'function') return;
    try {
      const url = URL.createObjectURL(new Blob([SOURCE], { type: 'text/javascript' }));
      this.worker = new Worker(url);
      URL.revokeObjectURL(url);
      this.worker.onmessage = () => this.fn?.();
    } catch {
      this.worker = null;
    }
  }

  /** fn alle ms Millisekunden aufrufen (ersetzt einen laufenden Takt) */
  start(ms: number, fn: () => void): void {
    this.stop();
    this.fn = fn;
    if (this.worker) this.worker.postMessage(ms);
    else this.timer = setInterval(fn, ms);
  }

  stop(): void {
    this.fn = null;
    this.worker?.postMessage(0);
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  get running(): boolean {
    return this.fn !== null;
  }
}
