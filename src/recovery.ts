// Sicherung der laufenden Aufnahme: Die Blöcke landen alle paar Sekunden in IndexedDB. Stürzt
// der Browser ab oder beendet Android den Tab mitten im Take, ist er beim nächsten Start noch
// da (App.recoverTake). Nach einer normal beendeten Aufnahme wird die Sicherung gelöscht.
import * as db from './storage/db';

/** So oft (ms) wird gesichert */
export const TAKE_FLUSH_MS = 2000;

export class TakeSaver {
  private info: db.TakeInfo | null = null;
  private pending: Float32Array[][] = [];
  private seq = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Schreibvorgänge nacheinander, damit Löschen nie vor einem laufenden Schreiben landet */
  private queue: Promise<void> = Promise.resolve();

  begin(info: db.TakeInfo): void {
    this.stopTimer();
    this.info = { ...info };
    this.pending = [];
    this.seq = 0;
    const snap = { ...this.info };
    this.enqueue(() => db.takeBegin(snap));
    this.timer = setInterval(() => this.flush(), TAKE_FLUSH_MS);
  }

  /** Neue Blöcke (je Kanal) merken; geschrieben wird beim nächsten flush */
  push(data: Float32Array[]): void {
    if (this.info) this.pending.push(data);
  }

  /** Startposition nachtragen, sobald sie bekannt ist */
  setStart(start: number): void {
    if (!this.info || this.info.start !== null) return;
    this.info.start = start;
    const snap = { ...this.info };
    this.enqueue(() => db.takeUpdate(snap));
  }

  get waitingForStart(): boolean {
    return this.info !== null && this.info.start === null;
  }

  flush(): void {
    if (!this.info || !this.pending.length) return;
    const blocks = this.pending;
    this.pending = [];
    const chans = this.info.channels;
    const n = blocks.reduce((m, b) => m + b[0].length, 0);
    const out = Array.from({ length: chans }, () => new Float32Array(n));
    let o = 0;
    for (const b of blocks) {
      out.forEach((ch, c) => ch.set(b[c] ?? b[0], o));
      o += b[0].length;
    }
    const seq = this.seq++;
    this.enqueue(() => db.takeAppend(seq, out));
  }

  /** Aufnahme regulär beendet (Take ist gespeichert) oder verworfen: Sicherung löschen */
  finish(): Promise<void> {
    this.stopTimer();
    this.info = null;
    this.pending = [];
    return this.enqueue(() => db.takeClear());
  }

  private stopTimer(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  private enqueue(fn: () => Promise<void>): Promise<void> {
    this.queue = this.queue.then(fn).catch((e) => console.warn('Aufnahme-Sicherung', e));
    return this.queue;
  }
}
