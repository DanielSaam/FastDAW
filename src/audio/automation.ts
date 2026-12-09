// Automation auf Web-Audio-Parametern planen: sample-genau über AudioParam-Ereignisse, live in
// der Engine (pro Wiedergabe-Segment) und offline beim WAV-Export. Logik siehe ../automation.ts.
import { type AutoEvent, type AutoParam, type AutoPoint, automationEvents } from '../automation';

/** Die drei automatisierbaren Glieder eines Kanalzugs */
export type AutoTargets = Record<AutoParam, AudioParam>;

/**
 * Plant die Linie für den Timeline-Abschnitt [from, to), der zur Kontextzeit `at` beginnt.
 * Mit `skip` (Kontextzeit) beginnt die Planung erst dort, z. B. mitten im laufenden Segment.
 */
export function scheduleLane(target: AudioParam, lane: readonly AutoPoint[], param: AutoParam, at: number, from: number, to: number, skip = at): void {
  const start = Math.max(at, skip);
  const pos = from + (start - at);
  if (pos >= to) return;
  apply(target, automationEvents(lane, param, pos, to), start, pos);
}

function apply(target: AudioParam, events: readonly AutoEvent[], at: number, from: number): void {
  for (const e of events) {
    const when = at + (e.t - from);
    if (e.ramp) target.linearRampToValueAtTime(e.v, when);
    else target.setValueAtTime(e.v, when);
  }
}

/** Geplante Werte ab `now` verwerfen und den aktuellen Wert halten. */
export function holdParam(target: AudioParam, now: number): void {
  const p = target as AudioParam & { cancelAndHoldAtTime?: (t: number) => AudioParam };
  if (typeof p.cancelAndHoldAtTime === 'function') p.cancelAndHoldAtTime(now);
  else {
    const v = target.value;
    target.cancelScheduledValues(now);
    target.setValueAtTime(v, now);
  }
}
