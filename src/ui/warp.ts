// Warp-Dialog für einen Clip: Original-Tempo (aus dem Dateinamen, aus der Länge geschätzt oder
// von Hand), Modus BEATS/TONES, Warp aus, Session-Tempo vom Clip übernehmen.
// Sitzt wie der Umbenennen-Dialog oben am Bildschirm (Android-Tastatur verdeckt die untere Hälfte).
import type { App } from '../app';
import { type WarpMode, WARP_BPM_MAX, WARP_BPM_MIN, WARP_MODES, bpmFromLength, fmtBpm, bpmFromName, guessMode, warpFactor, warpFactorOk } from '../warp';

export async function warpDialog(app: App, clipId: string): Promise<void> {
  const found = app.findClip(clipId);
  if (!found) return;
  const { clip } = found;
  const p = app.project;
  const w = clip.warp;
  // Länge im Original: bei gewarpten Clips zurückrechnen
  const srcLen = w ? clip.duration / warpFactor(w.bpm, w.at) : clip.duration;
  const fromName = bpmFromName(clip.name);
  const fromLen = bpmFromLength(srcLen, p.beatsPerBar, p.bpm);
  let bpm = w?.bpm ?? fromName ?? fromLen?.bpm ?? p.bpm;
  let mode: WarpMode = w?.mode ?? guessMode(clip.name);
  let source = w ? 'eingestellt' : fromName ? 'aus dem Dateinamen' : fromLen ? `geschätzt: ${fromLen.bars} Takt${fromLen.bars > 1 ? 'e' : ''} lang` : 'unbekannt, bitte eingeben';

  type Act = 'warp' | 'off' | 'tempo' | null;
  const act = await new Promise<Act>((resolve) => {
    const back = document.createElement('div');
    back.className = 'rename-backdrop';
    back.innerHTML = `
      <form class="rename-box warp-box">
        <div class="rename-title"></div>
        <div class="warp-row">
          <span class="warp-lbl">ORIGINAL</span>
          <button type="button" class="hw-flat warp-step" data-mul="0.5" title="Halbes Tempo">÷2</button>
          <button type="button" class="hw-flat warp-step" data-add="-1">−</button>
          <input class="rename-input warp-bpm" inputmode="decimal" autocomplete="off" enterkeyhint="done">
          <button type="button" class="hw-flat warp-step" data-add="1">+</button>
          <button type="button" class="hw-flat warp-step" data-mul="2" title="Doppeltes Tempo">×2</button>
          <span class="warp-lbl">BPM</span>
        </div>
        <div class="warp-info"></div>
        <div class="warp-row warp-modes"></div>
        <div class="rename-row warp-actions">
          <button type="submit" class="hw-flat" data-ok>WARP</button>
          ${w ? '<button type="button" class="hw-flat" data-off>Warp aus</button>' : ''}
          <button type="button" class="hw-flat" data-tempo>Als Session-Tempo</button>
          <button type="button" class="hw-flat" data-cancel>Abbrechen</button>
        </div>
      </form>`;
    const q = <T extends HTMLElement>(s: string) => back.querySelector(s) as T;
    q('.rename-title').textContent = `WARP · ${clip.name}`;
    const input = q<HTMLInputElement>('.warp-bpm');
    const info = q<HTMLElement>('.warp-info');
    const ok = q<HTMLButtonElement>('[data-ok]');
    const tempo = q<HTMLButtonElement>('[data-tempo]');
    const modes = q<HTMLElement>('.warp-modes');
    const label = document.createElement('span');
    label.className = 'warp-lbl';
    label.textContent = 'MODUS';
    modes.append(label);
    const hint = document.createElement('span');
    hint.className = 'warp-hint';
    for (const m of WARP_MODES) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'hw-flat warp-mode';
      b.dataset.mode = m.id;
      b.textContent = m.label;
      b.onclick = () => {
        mode = m.id;
        update();
      };
      modes.append(b);
    }
    modes.append(hint);

    const valid = (v: number) => v >= WARP_BPM_MIN && v <= WARP_BPM_MAX;
    const update = (fromInput = false) => {
      if (!fromInput) input.value = fmtBpm(bpm);
      const f = warpFactor(bpm, p.bpm);
      const ratio = Math.abs(f - 1) < 0.0005 ? 'gleiches Tempo, keine Dehnung' : f > 1 ? `${((f - 1) * 100).toFixed(1)} % langsamer` : `${((1 - f) * 100).toFixed(1)} % schneller`;
      info.textContent = valid(bpm)
        ? `${source} · Session ${fmtBpm(p.bpm)} BPM · ${ratio}${warpFactorOk(bpm, p.bpm) ? '' : ' (zu weit, höchstens Faktor 4)'}`
        : `Tempo zwischen ${WARP_BPM_MIN} und ${WARP_BPM_MAX} BPM`;
      ok.disabled = !valid(bpm) || !warpFactorOk(bpm, p.bpm);
      tempo.disabled = !valid(bpm) || bpm < 30 || bpm > 300;
      for (const b of modes.querySelectorAll<HTMLElement>('.warp-mode')) b.classList.toggle('on', b.dataset.mode === mode);
      hint.textContent = WARP_MODES.find((m) => m.id === mode)!.hint;
    };
    input.oninput = () => {
      const v = Number(input.value.replace(',', '.'));
      bpm = v;
      source = 'von Hand';
      update(true);
    };
    for (const b of back.querySelectorAll<HTMLButtonElement>('.warp-step')) {
      b.onclick = () => {
        const next = b.dataset.mul ? bpm * Number(b.dataset.mul) : Math.round(bpm) + Number(b.dataset.add);
        if (!valid(next)) return;
        bpm = Math.round(next * 100) / 100;
        source = 'von Hand';
        update();
      };
    }
    const done = (v: Act) => {
      back.remove();
      resolve(v);
    };
    q<HTMLFormElement>('form').onsubmit = (e) => {
      e.preventDefault();
      if (!ok.disabled) done('warp');
    };
    tempo.onclick = () => done('tempo');
    back.querySelector<HTMLButtonElement>('[data-off]')?.addEventListener('click', () => done('off'));
    q<HTMLButtonElement>('[data-cancel]').onclick = () => done(null);
    back.addEventListener('pointerdown', (e) => e.target === back && done(null));
    input.addEventListener('keydown', (e) => e.key === 'Escape' && done(null));
    update();
    document.body.append(back);
  });

  if (act === 'warp') await app.setClipWarp(clipId, { bpm, mode });
  else if (act === 'off') await app.setClipWarp(clipId, null);
  else if (act === 'tempo') {
    // Erst das Session-Tempo, dann den Clip warpen: bei gleichem Tempo muss nichts gerechnet werden
    const target = Math.round(bpm * 100) / 100;
    if ((await app.setBpm(target)) || app.project.bpm === target) await app.setClipWarp(clipId, { bpm: target, mode });
  }
}
