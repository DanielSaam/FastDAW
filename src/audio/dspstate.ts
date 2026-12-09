// Merkt sich, in welchen Audio-Kontexten der DSP-Worklet (dsp-worklet.ts) schon geladen ist.
// Geladen wird er in masterchain.ts (loadMasterDsp); FX-Module, die darin rechnen, melden sich
// hier an und bekommen ihren Worklet-Knoten, sobald er da ist. Ohne Import der Worklet-URL,
// damit die Effekt-Dateien auch in Tests (ohne Vite-Worker) ladbar bleiben.

const ready = new WeakSet<BaseAudioContext>();
const waiting = new WeakMap<BaseAudioContext, (() => void)[]>();

/** Vom Lader gerufen, sobald addModule durch ist */
export function markDspReady(ctx: BaseAudioContext): void {
  ready.add(ctx);
  const list = waiting.get(ctx) ?? [];
  waiting.delete(ctx);
  for (const fn of list) fn();
}

export function dspReady(ctx: BaseAudioContext): boolean {
  return ready.has(ctx);
}

/** fn sofort ausführen, wenn der Worklet schon geladen ist, sonst sobald er es ist. */
export function whenDspReady(ctx: BaseAudioContext, fn: () => void): void {
  if (ready.has(ctx)) {
    fn();
    return;
  }
  const list = waiting.get(ctx) ?? [];
  list.push(fn);
  waiting.set(ctx, list);
}
