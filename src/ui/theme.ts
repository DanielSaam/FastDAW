// Farben, die direkt ins Canvas gezeichnet werden (Lineal, Raster, Wellenform, Piano Roll). Gehören
// zum Look "Studio bei Nacht" in styles.css; wer die Optik ändert, ändert sie hier mit.
export const INK = {
  /** Lineal im Edit-Fenster und in der Piano Roll */
  rulerBg: '#1c1f23',
  /** Piano Roll: Lineal über dem Clip-Bereich */
  rulerClip: '#262a2f',
  rulerLine: '#000000',
  rulerText: '#9aa3ad',
  rulerTick: '#5d656e',
  rulerSub: '#4b525a',
  /** Marker-Spur über dem Lineal (Verlauf oben/unten) */
  markerTop: '#2a2e33',
  markerBottom: '#202327',
  /** Wellenform und MIDI-Noten im Clip: hell auf dunklem Clip */
  wave: 'rgba(236,242,248,0.9)',
  waveOver: '#ff5a4a',
};

/** Rasterlinien über den Spuren: Takt, Zählzeit, Unterteilung (Grid) bzw. nur Takte (Slip) */
export const GRID_INK = ['rgba(160,190,220,0.22)', 'rgba(160,190,220,0.12)', 'rgba(160,190,220,0.06)'];
export const SLIP_INK = ['rgba(160,190,220,0.10)', null, null];
