// Hochformat am Handy: eigene Anordnung von Leiste, Edit, Mix und eine Aufnahme-Ansicht.
// Dieselbe Bedingung steht als Media Query in styles.css (Abschnitt „Hochformat“).

const QUERY = '(orientation: portrait) and (max-width: 700px)';
const mq = typeof matchMedia === 'function' ? matchMedia(QUERY) : null;

/** Handy hochkant */
export function isPortrait(): boolean {
  return mq?.matches ?? false;
}

/** Ruft fn bei jedem Wechsel zwischen Hoch- und Querformat. */
export function onPortraitChange(fn: (portrait: boolean) => void): void {
  mq?.addEventListener('change', (e) => fn(e.matches));
}
