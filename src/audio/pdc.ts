// Laufzeitausgleich (PDC, "plug-in delay compensation"): Manche Module verzögern das Signal
// (Oversampling in TUBE und TAPE). Ohne Ausgleich läge eine solche Spur gegen alle anderen
// versetzt, bei Doppel-Mikrofonierung oder parallelen Spuren gäbe es Kammfilter.
//
// Jede Spur bekommt vor dem Fader eine Verzögerung, sodass jeder Weg bis zur Summe gleich lang
// ist: eigene Laufzeit + Laufzeit der Routing-Ordner, durch die sie läuft + Ausgleich = Maximum.
// Routing-Ordner selbst bekommen keinen Ausgleich, den tragen ihre Spuren. Live (engine.ts) und
// beim Export (export.ts) gilt derselbe Plan. Reine Logik, alle Werte in Samples.
import { LIMIT_LOOKAHEAD } from '../master';
import { type Project, type Track, busChain, isBus } from '../model';
import { rackLatency } from './fxrack';

/** Eigene Laufzeit eines Kanalzugs (Samples). EQ und Kompressor rechnen ohne Verzögerung. */
export function trackLatency(t: Pick<Track, 'fx'>): number {
  return rackLatency(t.fx);
}

export interface PdcPlan {
  /** Ausgleich je Spur (Samples); Routing-Ordner und Spuren ohne Ausgleich fehlen */
  delays: Map<string, number>;
  /** Längster Weg bis zur Summe (Samples): um so viel kommt alles später an */
  max: number;
}

/**
 * Plant den Ausgleich für die aktiven Kanalzüge `active` (ohne ausgeblendete Spuren). Spuren in
 * einem Routing-Ordner zählen dessen Laufzeit (und die äußerer Ordner) mit.
 */
export function planPdc(p: Pick<Project, 'tracks'>, active: readonly Track[]): PdcPlan {
  const own = new Map<string, number>();
  for (const t of active) own.set(t.id, trackLatency(t));
  const paths: [string, number][] = [];
  let max = 0;
  for (const t of active) {
    if (isBus(t)) continue;
    let path = own.get(t.id) ?? 0;
    for (const b of busChain(p, t)) path += own.get(b.id) ?? trackLatency(b);
    paths.push([t.id, path]);
    if (path > max) max = path;
  }
  const delays = new Map<string, number>();
  for (const [id, path] of paths) if (max - path > 0) delays.set(id, max - path);
  return { delays, max };
}

/** Laufzeit der Master-Sektion (Samples): Master-Rack und Vorausschau des Limiters. */
export function masterLatency(p: Pick<Project, 'master'>, sampleRate: number): number {
  let n = rackLatency(p.master.fx);
  if (p.master.limiter.on) n += Math.max(1, Math.round(LIMIT_LOOKAHEAD * sampleRate)) - 1;
  return n;
}
