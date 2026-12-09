// Kanaleingang und Panorama einer Spur, je nach Mono- oder Stereo-Spur.
//
// Mono-Spur: Der Eingang mischt Stereo-Clips zu Mono zusammen ((L+R)/2). Vor dem Pan-Regler
// (StereoPannerNode) liegt das Signal immer doppelt mono auf beiden Kanälen (Mitte = 0 dB).
// Stereo-Spur: Der Eingang hält beide Kanäle (Mono-Clips liegen auf beiden Seiten), der Pan-Regler
// wirkt als Balance wie an einem Stereo-Kanalzug der Konsole: Mitte = beide Seiten unverändert,
// nach rechts wird links leiser, nach links rechts. Eine Seite wandert nie in die andere.

/** Pegel (linear) einer Seite bei Balance `pan` (-1 … +1). side = -1 links, +1 rechts. */
export function balanceGain(pan: number, side: -1 | 1): number {
  const p = Math.max(-1, Math.min(1, pan)) * side;
  // Zur eigenen Seite hin bleibt der Pegel, zur anderen Seite hin fällt er mit Kosinus (-3 dB bei halb)
  return p >= 0 ? 1 : Math.cos((-p * Math.PI) / 2);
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
    if (!stereo) {
      // Vor dem Panner immer auf zwei Kanäle bringen. Ohne das hängt die Kanalzahl am Panner davon
      // ab, was davor gerade Signal liefert: Der (auch ausgeschaltete) Kompressor und Stereo-Effekte
      // im Rack geben zwei Kanäle aus, sonst kommt Mono an. Der StereoPannerNode rechnet Mono und
      // Stereo mit verschiedenen Kennlinien (Mono in der Mitte -3 dB), und der Pegel sprang
      // zufällig um 3 dB, im Export wie live. Zwei Kanäle sind der Stand, den man meist gehört hat.
      const up = ctx.createGain();
      up.channelCount = 2;
      up.channelCountMode = 'explicit';
      up.channelInterpretation = 'speakers';
      const pan = ctx.createStereoPanner();
      up.connect(pan);
      this.input = up;
      this.output = pan;
      this.param = pan.pan;
      this.nodes = [up, pan];
      return;
    }
    // Balance: ein Steuerwert (ConstantSource) läuft über je eine Kennlinie (WaveShaper) auf die
    // Pegel von links und rechts. So bleibt der Wert ein einziger AudioParam, sample-genau automatisierbar.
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
      shape.curve = balanceCurve(side);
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
