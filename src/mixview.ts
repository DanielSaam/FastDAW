// Mixer-Ansicht wie "Mix Window View" in Pro Tools: schmale Kanalzüge (Narrow Mix) und
// ein- und ausblendbare Sektionen. Reine Bedienoberflächen-Einstellung: gilt für alle Sessions,
// liegt im localStorage und ist nicht Teil von Undo.

/** Ausblendbare Sektionen eines Kanalzugs, von oben nach unten. Fader, Tasten und Scribble-Strip bleiben immer. */
export const MIX_SECTIONS = ['meter', 'eq', 'dyn', 'fx', 'sends', 'auto'] as const;
export type MixSection = (typeof MIX_SECTIONS)[number];

export const MIX_SECTION_LABEL: Record<MixSection, string> = {
  meter: 'VU-Meter',
  eq: 'EQ',
  dyn: 'Dynamics (DYN)',
  fx: 'FX-Rack',
  sends: 'Sends A/B',
  auto: 'Automationsmodus',
};

export interface MixView {
  /** Schmale Kanalzüge mit abgekürzten Namen */
  narrow: boolean;
  /** Ausgeblendete Sektionen */
  hidden: MixSection[];
  /** Hochformat: ein Kanalzug bildschirmfüllend (Kanal-Detail) statt vier nebeneinander */
  one: boolean;
}

export const MIX_VIEW_KEY = 'fastdaw.mixView';

export function defaultMixView(): MixView {
  return { narrow: false, hidden: [], one: false };
}

/** Liest gespeicherte Werte tolerant: Unbekanntes oder Kaputtes fällt auf die Vorgabe zurück. */
export function parseMixView(raw: string | null): MixView {
  const v = defaultMixView();
  if (!raw) return v;
  try {
    const o = JSON.parse(raw) as Partial<MixView>;
    v.narrow = o.narrow === true;
    v.one = o.one === true;
    if (Array.isArray(o.hidden)) v.hidden = MIX_SECTIONS.filter((s) => o.hidden!.includes(s));
  } catch {
    // kaputter Eintrag: Vorgabe
  }
  return v;
}

export function loadMixView(storage: Pick<Storage, 'getItem'> | undefined = globalThis.localStorage): MixView {
  try {
    return parseMixView(storage?.getItem(MIX_VIEW_KEY) ?? null);
  } catch {
    return defaultMixView();
  }
}

export function saveMixView(v: MixView, storage: Pick<Storage, 'setItem'> | undefined = globalThis.localStorage): void {
  try {
    storage?.setItem(MIX_VIEW_KEY, JSON.stringify(v));
  } catch {
    // privater Modus o. ä.: Einstellung gilt dann nur bis zum Neuladen
  }
}

export function toggleSection(v: MixView, s: MixSection): MixView {
  const hidden = v.hidden.includes(s) ? v.hidden.filter((x) => x !== s) : [...v.hidden, s];
  return { ...v, hidden: MIX_SECTIONS.filter((x) => hidden.includes(x)) };
}

const VOWEL = /[aeiouäöü]/i;

/**
 * Kürzt einen Spurnamen für den schmalen Scribble-Strip, ähnlich wie Pro Tools: erst Leer- und
 * Sonderzeichen raus, dann Vokale von hinten (nie den ersten Buchstaben eines Worts), dann
 * Kleinbuchstaben von hinten. Ziffern am Ende bleiben stehen ("Audio 12" → "Ad12").
 */
export function abbreviateName(name: string, max: number): string {
  const trimmed = name.trim();
  if (trimmed.length <= max) return trimmed;
  // Wortanfänge merken: aus "Lead Vocal" wird "LdVcl" (5 Zeichen), das V von Vocal bleibt stehen
  const chars: { c: string; start: boolean }[] = [];
  let start = true;
  for (const c of trimmed) {
    if (/[\s_\-.]/.test(c)) {
      start = true;
      continue;
    }
    chars.push({ c, start });
    start = false;
  }
  const len = () => chars.length;
  if (len() <= max) return chars.map((x) => x.c).join('');
  // Ziffern am Ende (Kanalnummer) sind am wichtigsten
  let tail = len();
  while (tail > 0 && /\d/.test(chars[tail - 1].c)) tail--;
  const drop = (test: (x: { c: string; start: boolean }) => boolean) => {
    for (let i = tail - 1; i > 0 && len() > max; i--) {
      if (!chars[i].start && test(chars[i])) {
        chars.splice(i, 1);
        tail--;
      }
    }
  };
  drop((x) => VOWEL.test(x.c));
  drop((x) => x.c !== x.c.toUpperCase());
  drop(() => true);
  if (len() > max) {
    // Nur noch Ziffern bzw. Wortanfänge: vorne abschneiden, Ende behalten
    const digits = chars.slice(tail);
    const head = chars.slice(0, Math.max(0, max - digits.length));
    return [...head, ...digits].slice(-max).map((x) => x.c).join('');
  }
  return chars.map((x) => x.c).join('');
}
