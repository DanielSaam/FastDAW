// Clip-Hüllkurve für Wiedergabe und Export: Fades (geplante Kurven) und Clip-Gain.
import { type Fades, fadeEnvelope } from '../fades';
import { dbToGain } from '../model';

export interface ClipVoice {
  /** Hier hinein kommt die AudioBufferSourceNode */
  input: AudioNode;
  /** Clip-Gain, lässt sich während der Wiedergabe live nachziehen */
  gain: GainNode;
}

/**
 * Baut Fade- und Gain-Stufe eines Clips für ein Wiedergabefenster: Quelle → Fade → Clip-Gain → dest.
 * when = Kontextzeit des Fensteranfangs, skip/dur = Fenster in Clip-lokaler Zeit.
 */
export function clipVoice(
  ctx: BaseAudioContext,
  dest: AudioNode,
  f: Fades,
  duration: number,
  gainDb: number,
  when: number,
  skip: number,
  dur: number,
): ClipVoice {
  const gain = ctx.createGain();
  gain.gain.value = dbToGain(gainDb);
  gain.connect(dest);
  if (f.fadeIn <= 0 && f.fadeOut <= 0) return { input: gain, gain };
  const env = fadeEnvelope(f, duration, skip, dur);
  const fade = ctx.createGain();
  fade.connect(gain);
  const p = fade.gain;
  p.value = env.initial;
  // Anfangswert nur setzen, wenn nicht gleichzeitig eine Kurve beginnt (sonst kollidieren die Ereignisse)
  if (!env.steps.length || env.steps[0].at > 0) p.setValueAtTime(env.initial, when);
  for (const s of env.steps) p.setValueCurveAtTime(s.values, when + s.at, s.dur);
  return { input: fade, gain };
}
