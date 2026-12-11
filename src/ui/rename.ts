// Umbenennen-Dialog oben am Bildschirm.
// Auf Android-Handys im Querformat verdeckt die Bildschirmtastatur alles in der unteren Hälfte,
// also auch die Scribble-Strips. Deshalb wird nicht direkt im Strip getippt, sondern hier oben.

/** Rückgabewert, wenn im Dialog "Löschen" gedrückt wurde. */
export const DELETE = Symbol('delete');

export interface RenameOptions {
  maxLength?: number;
  /** Schnellauswahl unter dem Eingabefeld (ein Tipp übernimmt den Namen) */
  presets?: readonly string[];
  /** Zeigt zusätzlich eine Löschen-Taste */
  deletable?: boolean;
  /** Eingabe nicht in Großbuchstaben darstellen (für Marker-Namen) */
  mixedCase?: boolean;
  /** Zahlentastatur (für Anzahlen) */
  numeric?: boolean;
}

export function renameDialog(title: string, current: string, maxLength?: number): Promise<string | null>;
export function renameDialog(title: string, current: string, opts: RenameOptions): Promise<string | typeof DELETE | null>;
export function renameDialog(title: string, current: string, arg: number | RenameOptions = 12): Promise<string | typeof DELETE | null> {
  const opts: RenameOptions = typeof arg === 'number' ? { maxLength: arg } : arg;
  return new Promise((resolve) => {
    const back = document.createElement('div');
    back.className = 'rename-backdrop';
    back.innerHTML = `
      <form class="rename-box">
        <div class="rename-title"></div>
        <div class="rename-row">
          <input class="rename-input" autocomplete="off" autocapitalize="characters" spellcheck="false" enterkeyhint="done">
          <button type="submit" class="hw-flat">OK</button>
          ${opts.deletable ? '<button type="button" class="hw-flat danger" data-delete>Löschen</button>' : ''}
          <button type="button" class="hw-flat" data-cancel>Abbrechen</button>
        </div>
        <div class="rename-presets"></div>
      </form>`;
    const form = back.querySelector('form')!;
    const input = back.querySelector('input')!;
    back.querySelector('.rename-title')!.textContent = title;
    input.value = current;
    input.maxLength = opts.maxLength ?? 12;
    if (opts.numeric) input.inputMode = 'numeric';
    if (opts.mixedCase) {
      input.classList.add('mixed');
      input.autocapitalize = 'words';
    }
    const done = (value: string | typeof DELETE | null) => {
      back.remove();
      resolve(value);
    };
    const presets = back.querySelector<HTMLElement>('.rename-presets')!;
    for (const name of opts.presets ?? []) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'hw-flat preset';
      b.textContent = name;
      b.onclick = () => done(name);
      presets.append(b);
    }
    if (!opts.presets?.length) presets.remove();
    form.onsubmit = (e) => {
      e.preventDefault();
      const v = input.value.trim();
      done(v ? v : null);
    };
    back.querySelector<HTMLButtonElement>('[data-cancel]')!.onclick = () => done(null);
    const del = back.querySelector<HTMLButtonElement>('[data-delete]');
    if (del) del.onclick = () => done(DELETE);
    back.addEventListener('pointerdown', (e) => e.target === back && done(null));
    input.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      done(null);
    });
    document.body.append(back);
    // Mit Schnellauswahl nicht sofort die Tastatur öffnen, die würde die Auswahl verdecken
    if (!opts.presets?.length) {
      input.focus();
      input.select();
    }
  });
}
