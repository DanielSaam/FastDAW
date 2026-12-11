// Gemeinsame Typen des FX-Racks. Ein Effekt ist ein "Modul" mit Frontplatte (Parameter-Liste)
// und einer Audio-Kette (create). Neue Effekte brauchen nur eine Datei mit einer FxDef und einen
// Eintrag in registry.ts; Rack, Oberfläche, Speichern, Backup und WAV-Export kommen von selbst mit.

/** Ein eingesetztes Modul im Rack einer Spur. Reines JSON, landet so in Session und Backup. */
export interface FxUnit {
  id: string;
  /** Schlüssel in der Registry, z. B. 'tape' */
  type: string;
  /** IN-Taste: false = überbrückt (kostet dann keine Rechenzeit) */
  on: boolean;
  /** Reglerwerte, Schlüssel = FxParamDef.id */
  params: Record<string, number>;
  /** Nur type 'plugin': welches fremde Plugin (VST3/CLAP) und sein gespeicherter Zustand */
  plugin?: PluginRef;
}

/**
 * Fremdes Plugin im Rack (nur Desktop-App). Im Browser bleibt das Modul überbrückt, der Zustand
 * wird aber unverändert mitgespeichert.
 */
export interface PluginRef {
  format: 'vst3' | 'clap';
  /** Datei oder Bundle auf dem Rechner, auf dem es eingesetzt wurde */
  path: string;
  /** VST3: Klassen-ID (32 Hex-Zeichen), CLAP: Plugin-ID */
  id: string;
  name: string;
  vendor: string;
  /** Zustand des Plugins (Base64), wie es ihn selbst speichert */
  state?: string;
}

export interface FxParamDef {
  id: string;
  /** Beschriftung auf der Frontplatte */
  label: string;
  min: number;
  max: number;
  def: number;
  /** Knopf läuft logarithmisch (Frequenzen, Zeiten) */
  log?: boolean;
  /** Raster für gespeicherte Werte */
  step?: number;
  /** Schalter mit festen Stellungen statt Drehknopf; Werte 0 … options.length - 1 */
  options?: string[];
  /** Einheit für die Wertanzeige: 'dB', 'dBr' (Bereich, ohne Vorzeichen), '%', 'Hz', 'ms', 's' */
  unit?: string;
  /** Kappenfarbe des Knopfs */
  color?: string;
  /** Endbeschriftung links/rechts am Knopf */
  ends?: [string, string];
  /** Großer Knopf (Hauptregler wie GAIN/PEAK REDUCTION) */
  big?: boolean;
  /** Kein Bedienelement auf der Frontplatte (z. B. gelerntes Rauschbild des DENOISER) */
  hidden?: boolean;
  /** Wird beim Laden auf die Grundstellung gesetzt (Zustand wie "lernt gerade") */
  transient?: boolean;
}

/** Laufende Audio-Kette eines Moduls (live und offline beim Export). */
export interface FxProcessor {
  readonly input: AudioNode;
  readonly output: AudioNode;
  /** Reglerwerte übernehmen; smooth = klickfrei gleiten (live), sonst direkt setzen (Export). */
  apply(params: Record<string, number>, smooth: boolean): void;
  /** Songtempo, für Effekte mit Tempo-Sync (Echo). Wird vom Rack bei jeder Änderung gemeldet. */
  setTempo?(bpm: number): void;
  /** Aktuelle Pegelreduktion in dB (Dynamik-Module), für das Meter auf der Frontplatte */
  readonly reduction?: number;
  /** Frisch gelerntes Rauschbild (DENOISER), einmal abholbar */
  takeLearned?(): number[] | null;
  /**
   * Modul fliegt raus (Rack, Spur gelöscht, Session gewechselt). Pflicht für alles, was von selbst
   * weiterläuft: gestartete Oszillatoren (LFOs) und Worklet-Knoten rechnen sonst ewig weiter,
   * auch ohne Verbindung, und halten die übrige Kette am Leben.
   */
  dispose?(): void;
}

/** Gruppe in der Auswahlliste (siehe FX_CATEGORIES in registry.ts) */
/** 'plugin' = fremde Plugins, eigene Spalte nur in der Desktop-App */
export type FxCategory = 'dyn' | 'color' | 'space' | 'plugin';

export interface FxDef {
  /** Fester Schlüssel, wird gespeichert. Nie umbenennen. */
  type: string;
  /** Schriftzug auf der Frontplatte */
  name: string;
  /** Kurzname für Listen und Anzeigen */
  short: string;
  /** Ein Satz für die Auswahlliste */
  description: string;
  /** Spalte in der Auswahlliste */
  category: FxCategory;
  /** Farbe der Frontplatte und der Schrift */
  plate: string;
  ink: string;
  params: FxParamDef[];
  /**
   * Zierde auf der Frontplatte: 'reels' = zwei Bandspulen, die bei Wiedergabe laufen,
   * 'lfo' = Lampe, die im Takt von RATE pulsiert
   */
  deco?: 'reels' | 'lfo';
  /** Doppelt breite Frontplatte (belegt optisch zwei Plätze, Regler in drei Spalten) */
  wide?: boolean;
  /**
   * Meter auf der Frontplatte, gespeist aus FxProcessor.reduction:
   * 'vu' = Zeigerinstrument für die Pegelreduktion, 'leds' = GR-LED-Kette,
   * 'gate' = Lampen OPEN/SHUT plus LED-Kette, 'tune' = Notenanzeige plus Cent-Kette
   * (reduction ist dann ein Wert aus audio/tunedsp.ts encodeTune), 'denoise' = Anzeige des
   * Rauschbilds mit LEARN-Taste plus LED-Kette der Absenkung.
   */
  meter?: 'vu' | 'leds' | 'gate' | 'tune' | 'denoise';
  /**
   * Eigene Frontplatten-Gestaltung: CSS-Klasse fx-skin-<skin>. Jeder Regler steckt in einem
   * Element mit Klasse fx-p-<param-id>, das Meter in .fx-meter; so kann das CSS die Anordnung
   * per grid-area frei bestimmen.
   */
  skin?: string;
  /**
   * Laufzeit in Samples, um die das Modul das Signal verzögert (z. B. Oversampling). Die Engine
   * gleicht sie über alle Spuren aus (audio/pdc.ts), damit alles phasengleich bleibt.
   */
  latency?(params: Record<string, number>): number;
  /** Ausklang in s hinter dem letzten Ton (Hall, Echo), damit der Export ihn nicht abschneidet */
  tail?(params: Record<string, number>, bpm: number): number;
  create(ctx: BaseAudioContext): FxProcessor;
}
