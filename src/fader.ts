// Fader-Kennlinie (Position 0…1 ↔ dB), angelehnt an klassische Konsolen. Ohne DOM, damit
// auch die Automation (Linien im Edit-Fenster, Interpolation) sie nutzen kann.

const FADER_TABLE: [number, number][] = [
  [0, -Infinity],
  [0.04, -70],
  [0.1, -50],
  [0.18, -40],
  [0.3, -30],
  [0.42, -20],
  [0.55, -10],
  [0.63, -5],
  [0.75, 0],
  [0.87, 6],
  [1, 12],
];

export function faderPosToDb(pos: number): number {
  if (pos <= 0) return -Infinity;
  for (let i = 1; i < FADER_TABLE.length; i++) {
    const [p1, d1] = FADER_TABLE[i];
    if (pos <= p1) {
      const [p0, d0] = FADER_TABLE[i - 1];
      if (d0 === -Infinity) return -70 - (1 - pos / p1) * 60;
      return d0 + ((pos - p0) / (p1 - p0)) * (d1 - d0);
    }
  }
  return 12;
}

export function faderDbToPos(db: number): number {
  // Unterer Bereich reicht bis -130 dB (siehe faderPosToDb); -999 ist der gespeicherte Wert für -∞
  if (db <= -130) return 0;
  for (let i = 1; i < FADER_TABLE.length; i++) {
    const [p1, d1] = FADER_TABLE[i];
    if (db <= d1) {
      const [p0, d0] = FADER_TABLE[i - 1];
      if (d0 === -Infinity) return Math.max(0, p1 * (1 - (-70 - db) / 60));
      return p0 + ((db - d0) / (d1 - d0)) * (p1 - p0);
    }
  }
  return 1;
}

