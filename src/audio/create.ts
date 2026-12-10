// Wählt die Audio-Engine: im Browser Web Audio, in der Desktop-App die native Engine (Rust).
// Neue Funktionen der Oberfläche sprechen immer AudioEngine an und laufen so in beiden.
import { AudioEngine } from './engine';
import { type AudioStatus, isDesktop, native } from './native/bridge';
import { NativeEngine } from './native/engine';

let nativeStatus: AudioStatus | null = null;

/** Vor dem Anlegen der App aufrufen: fragt in der Desktop-App das Audiogerät ab (Samplerate). */
export async function prepareEngine(): Promise<void> {
  if (!isDesktop()) return;
  try {
    nativeStatus = await native.status();
  } catch (e) {
    console.error('Native Engine nicht erreichbar, nutze Web Audio', e);
  }
}

export function createEngine(): AudioEngine {
  return nativeStatus ? new NativeEngine(nativeStatus) : new AudioEngine();
}

export function nativeEngine(e: AudioEngine): NativeEngine | null {
  return e instanceof NativeEngine ? e : null;
}
