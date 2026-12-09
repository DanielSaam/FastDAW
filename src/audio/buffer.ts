// Audio-Puffer (latencyHint des AudioContext) und Aussetzer-Wächter.
//
// Ein kleiner Puffer gibt wenig Latenz, verzeiht dem Audiothread aber kaum eine Verspätung: Auf
// schwächeren Handys knackt es dann bei vielen Spuren. Ein größerer Puffer kostet Latenz (beim
// Einspielen über Kopfhörer spürbar), läuft aber stabil. Der Latenzausgleich für Aufnahmen rechnet
// die Ausgangslatenz ohnehin mit ein. Der Kontext lässt sich nur beim Anlegen einstellen, die Wahl
// wirkt also nach dem Neuladen und gilt für alle Sessions (localStorage).
//
// Aussetzer zählt Chrome in AudioContext.playbackStats (underrunEvents). Fehlt die Schnittstelle,
// meldet der Wächter einfach nichts.

export type BufferSize = 'small' | 'medium' | 'large';

export const BUFFER_SIZES: { id: BufferSize; label: string; hint: AudioContextLatencyCategory }[] = [
  { id: 'small', label: 'Klein (wenig Latenz)', hint: 'interactive' },
  { id: 'medium', label: 'Mittel', hint: 'balanced' },
  { id: 'large', label: 'Groß (stabil)', hint: 'playback' },
];

const KEY = 'fastdaw.audioBuffer';

export function loadBufferSize(): BufferSize {
  try {
    const v = localStorage.getItem(KEY);
    return BUFFER_SIZES.some((b) => b.id === v) ? (v as BufferSize) : 'small';
  } catch {
    return 'small';
  }
}

export function saveBufferSize(size: BufferSize): void {
  localStorage.setItem(KEY, size);
}

export function latencyHintFor(size: BufferSize): AudioContextLatencyCategory {
  return BUFFER_SIZES.find((b) => b.id === size)?.hint ?? 'interactive';
}

/** Ausschnitt aus AudioPlaybackStats, den wir lesen */
export interface PlaybackStats {
  underrunEvents: number;
  underrunDuration: number;
}

/** Aussetzer-Zähler des Kontexts, null wenn der Browser ihn nicht kennt. */
export function readUnderruns(ctx: AudioContext): PlaybackStats | null {
  const s = (ctx as AudioContext & { playbackStats?: PlaybackStats }).playbackStats;
  if (!s || typeof s.underrunEvents !== 'number') return null;
  return { underrunEvents: s.underrunEvents, underrunDuration: s.underrunDuration };
}

/**
 * Zählt Aussetzer ab einem Startpunkt (Beginn von Wiedergabe oder Aufnahme). check() liefert die
 * Zahl neuer Aussetzer seit dem letzten Aufruf (0 = alles gut).
 */
export class DropoutWatch {
  private base = 0;
  private last = 0;

  constructor(private read: () => PlaybackStats | null) {}

  start(): void {
    const s = this.read();
    this.base = this.last = s?.underrunEvents ?? 0;
  }

  /** Neue Aussetzer seit dem letzten check() */
  check(): number {
    const s = this.read();
    if (!s) return 0;
    const n = s.underrunEvents - this.last;
    this.last = s.underrunEvents;
    return Math.max(0, n);
  }

  /** Aussetzer seit start() */
  get total(): number {
    return Math.max(0, this.last - this.base);
  }
}
