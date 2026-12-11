// Animationsschleife, die schläft, wenn sich nichts bewegt.
//
// Schon eine leere requestAnimationFrame-Schleife lässt den Browser jedes Bild neu zusammensetzen
// (Commit samt allen sichtbaren Canvas-Flächen). Gemessen im Edit-Fenster mit 12 Spuren bei 6x
// gedrosselter CPU: rund 40 % eines Kerns, obwohl der Transport stand. Darum läuft die Schleife nur,
// solange etwas zu zeigen ist: Wiedergabe, Aufnahme, offener Eingang, Signal am Master (Hall-
// Fahnen nach Stop) und QUIET_MS nach der letzten Bedienung oder Änderung (Meter fallen zurück).

/** So lange läuft die Schleife nach der letzten Aktivität weiter (Meter-Rücklauf, Nadeln) */
export const QUIET_MS = 4000;

export class FrameLoop {
  private running = false;
  private last = 0;
  private lastActive = -Infinity;

  /**
   * frame: zeichnet ein Bild. busy: muss die Schleife weiterlaufen (z. B. Transport läuft)?
   * now/raf austauschbar für Tests.
   */
  constructor(
    private frame: (dt: number) => void,
    private busy: () => boolean,
    private now: () => number = () => performance.now(),
    private raf: (cb: (t: number) => void) => unknown = (cb) => requestAnimationFrame(cb),
  ) {}

  get isRunning(): boolean {
    return this.running;
  }

  /** Etwas hat sich geändert oder wurde bedient: (weiter) zeichnen */
  wake(): void {
    this.lastActive = this.now();
    if (this.running) return;
    this.running = true;
    this.last = this.lastActive;
    this.raf(this.step);
  }

  private step = (t: number): void => {
    const dt = Math.min(0.1, Math.max(0, (t - this.last) / 1000));
    this.last = t;
    this.frame(dt);
    const now = this.now();
    // Ruhezeit zählt ab dem letzten Bild, in dem noch etwas lief (Stop am Songende ohne Bedienung)
    if (this.busy()) this.lastActive = now;
    if (now - this.lastActive < QUIET_MS) this.raf(this.step);
    else this.running = false;
  };
}
