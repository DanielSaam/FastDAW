// Kanaleingang und Panorama einer Spur, je nach Mono- oder Stereo-Spur.
//
// Mono-Spur: Der Eingang mischt Stereo-Clips zu Mono zusammen ((L+R)/2), der Pan-Regler verteilt
// mit gleicher Leistung (-3-dB-Pan-Law wie Pro Tools: Mitte je Seite -3 dB, ganz außen 0 dB).
// Ein Stereo-Effekt im Rack einer Mono-Spur (Chorus) bleibt stereo, der Pan wirkt dann wie Balance
// mit derselben Kurve.
// Stereo-Spur: Der Eingang hält beide Kanäle (Mono-Clips liegen auf beiden Seiten), der Pan-Regler
// wirkt als Balance wie an einem Stereo-Kanalzug der Konsole: Mitte = beide Seiten unverändert,
// nach rechts wird links leiser, nach links rechts. Eine Seite wandert nie in die andere.

/** Pegel (linear) einer Seite bei Balance `pan` (-1 … +1). side = -1 links, +1 rechts. */
export function balanceGain(pan: number, side: -1 | 1): number {
  const p = Math.max(-1, Math.min(1, pan)) * side;
  // Zur eigenen Seite hin bleibt der Pegel, zur anderen Seite hin fällt er mit Kosinus (-3 dB bei halb)
  return p >= 0 ? 1 : Math.cos((-p * Math.PI) / 2);
}

/**
 * Pegel (linear) einer Seite einer Mono-Spur bei Pan `pan` (-1 … +1), Constant Power wie in
 * Pro Tools: Mitte je Seite -3 dB, ganz außen 0 dB auf der einen, nichts auf der anderen Seite.
 * Die Summe der Leistung bleibt an jeder Stelle gleich.
 */
export function panGain(pan: number, side: -1 | 1): number {
  const a = ((Math.max(-1, Math.min(1, pan)) + 1) * Math.PI) / 4;
  // Rundungsrest bei cos(π/2) bzw. sin(0) wegnehmen, damit ganz außen wirklich Stille ist
  const g = side < 0 ? Math.cos(a) : Math.sin(a);
  return Math.abs(g) < 1e-12 ? 0 : g;
}

/** Wertetabelle für den WaveShaper, der den Pan-Wert einer Mono-Spur in den Pegel einer Seite übersetzt. */
export function panCurve(side: -1 | 1, n = 1025): Float32Array<ArrayBuffer> {
  const c = new Float32Array(n);
  for (let i = 0; i < n; i++) c[i] = panGain((i / (n - 1)) * 2 - 1, side);
  return c;
}

/** Wertetabelle für den WaveShaper, der den Balance-Wert in den Pegel einer Seite übersetzt. */
export function balanceCurve(side: -1 | 1, n = 1025): Float32Array<ArrayBuffer> {
  const c = new Float32Array(n);
  for (let i = 0; i < n; i++) c[i] = balanceGain((i / (n - 1)) * 2 - 1, side);
  return c;
}

/** Eingangsglied einer Spur: legt fest, ob die Kette mono oder stereo rechnet. */
export function channelInput(ctx: BaseAudioContext, stereo: boolean): GainNode {
  const g = ctx.createGain();
  g.channelCount = stereo ? 2 : 1;
  g.channelCountMode = 'explicit';
  g.channelInterpretation = 'speakers';
  return g;
}

/**
 * Pan-Stufe einer Spur. `param` ist das automatisierbare Glied (-1 … +1) für Pan-Regler und
 * Automation, unabhängig davon, ob dahinter ein Panner oder eine Balance sitzt.
 */
export class TrackPanner {
  readonly input: AudioNode;
  readonly output: AudioNode;
  readonly param: AudioParam;
  private nodes: AudioNode[] = [];
  private ctrl: ConstantSourceNode | null = null;

  constructor(ctx: BaseAudioContext, readonly stereo: boolean) {
    // Ein Steuerwert (ConstantSource) läuft über je eine Kennlinie (WaveShaper) auf die Pegel von
    // links und rechts. So bleibt der Wert ein einziger AudioParam, sample-genau automatisierbar.
    // Der Eingang rechnet immer zweikanalig: Mono liegt dann doppelt auf beiden Seiten. Ohne das hing
    // die Kanalzahl davon ab, was davor gerade Signal lieferte (der Kompressor gibt auch ausgeschaltet zwei
    // Kanäle aus), und der Pegel einer Mono-Spur sprang zufällig um 3 dB.
    const input = ctx.createGain();
    input.channelCount = 2;
    input.channelCountMode = 'explicit';
    input.channelInterpretation = 'speakers';
    const split = ctx.createChannelSplitter(2);
    const merge = ctx.createChannelMerger(2);
    const ctrl = ctx.createConstantSource();
    ctrl.offset.value = 0;
    input.connect(split);
    const sides = ([-1, 1] as const).map((side, i) => {
      const g = ctx.createGain();
      g.gain.value = 0;
      const shape = ctx.createWaveShaper();
      shape.curve = stereo ? balanceCurve(side) : panCurve(side);
      ctrl.connect(shape).connect(g.gain);
      split.connect(g, i);
      g.connect(merge, 0, i);
      return [g, shape];
    });
    ctrl.start();
    this.ctrl = ctrl;
    this.input = input;
    this.output = merge;
    this.param = ctrl.offset;
    this.nodes = [input, split, merge, ctrl, ...sides.flat()];
  }

  dispose(): void {
    try {
      this.ctrl?.stop();
    } catch {
      /* schon gestoppt */
    }
    for (const n of this.nodes) n.disconnect();
  }
}
