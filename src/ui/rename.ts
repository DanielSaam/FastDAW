// Umbenennen-Dialog oben am Bildschirm.
// Auf Android-Handys im Querformat verdeckt die Bildschirmtastatur alles in der unteren Hälfte,
// also auch die Scribble-Strips. Deshalb wird nicht direkt im Strip getippt, sondern hier oben.

export function renameDialog(title: string, current: string, maxLength = 12): Promise<string | null> {
  return new Promise((resolve) => {
    const back = document.createElement('div');
    back.className = 'rename-backdrop';
    back.innerHTML = `
      <form class="rename-box">
        <div class="rename-title"></div>
        <div class="rename-row">
          <input class="rename-input" autocomplete="off" autocapitalize="characters" spellcheck="false" enterkeyhint="done">
          <button type="submit" class="hw-flat">OK</button>
          <button type="button" class="hw-flat" data-cancel>Abbrechen</button>
        </div>
      </form>`;
    const form = back.querySelector('form')!;
    const input = back.querySelector('input')!;
    back.querySelector('.rename-title')!.textContent = title;
    input.value = current;
    input.maxLength = maxLength;
    const done = (value: string | null) => {
      back.remove();
      resolve(value);
    };
    form.onsubmit = (e) => {
      e.preventDefault();
      const v = input.value.trim();
      done(v ? v : null);
    };
    back.querySelector<HTMLButtonElement>('[data-cancel]')!.onclick = () => done(null);
    back.addEventListener('pointerdown', (e) => e.target === back && done(null));
    input.addEventListener('keydown', (e) => e.key === 'Escape' && done(null));
    document.body.append(back);
    input.focus();
    input.select();
  });
}
