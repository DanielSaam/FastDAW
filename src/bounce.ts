// Bounce in Place auf Modell-Ebene: wie die Spur nach dem Rendern aussieht. Das Rendern selbst
// steckt in audio/export.ts (renderTrack), der Ablauf in App.bounceTrack.
import { createAuto } from './automation';
import { createComp } from './comp';
import { createEq } from './eq';
import { type Clip, type Track, uid } from './model';

/** Name mit Zusatz, passend für den Scribble-Strip (12 Zeichen). */
export function suffixName(name: string, suffix: string): string {
  return `${name.slice(0, 12 - suffix.length - 1).trimEnd()} ${suffix}`;
}

/**
 * Die Spur nach dem Bounce: ein Clip mit dem gerenderten Audio, Kanalkette flach (EQ, DYN und
 * FX sind eingerechnet). Pre Fader bleiben Fader, Pan und deren Automation wie sie waren; post
 * Fader sind sie eingerechnet und stehen auf 0 dB bzw. Mitte. Sends und Send-Automation bleiben.
 */
export function bounceTarget(src: Track, bufferId: string, buffer: Pick<AudioBuffer, 'duration' | 'numberOfChannels'>, start: number, postFader: boolean): Track {
  const copy: Track = JSON.parse(JSON.stringify(src));
  const clip: Clip = { id: uid(), bufferId, name: suffixName(src.name, 'BNC'), start, offset: 0, duration: buffer.duration };
  const auto = postFader ? { ...createAuto(), mode: src.auto.mode, sendA: copy.auto.sendA, sendB: copy.auto.sendB } : copy.auto;
  return {
    ...copy,
    // Post Fader ist das Ergebnis immer stereo (Pan steckt drin); pre Fader bleibt eine Mono-Spur
    // mono, außer ein Effekt im Rack hat Stereo erzeugt
    stereo: postFader || src.stereo || buffer.numberOfChannels >= 2,
    hidden: false,
    armed: false,
    solo: false,
    volumeDb: postFader ? 0 : src.volumeDb,
    pan: postFader ? 0 : src.pan,
    eq: createEq(src.eq.model),
    comp: createComp(),
    fx: [],
    auto,
    clips: [clip],
  };
}
