// AUX-Wege: zwei Sends pro Kanalzug (A und B) und zwei Return-Kanäle, wie an der Konsole.
//
//   Kanal ─ … ─ FX-Rack ─┬─ Fader ─ Mute ─ Pan ─┬─────────────── Summe
//                        │ PRE                  │ POST
//                        └──── SEND A/B ────────┘
//                                 │
//   AUX-Return:  Σ Sends ─ FX-Rack (Hall bzw. Echo, 100 % wet) ─ Fader ─ Mute ─ Summe
//
// Die Returns münden vor dem Bus-Kompressor in die Summe. Ein Return ohne offenen Send (oder
// gemutet) wird vom Eingang getrennt und rechnet nicht.
//
// Reine Logik ohne Web Audio, damit testbar. Audio: audio/auxbus.ts.
import { type FxUnit, createUnit, normalizeRack, rackTail } from './fx/registry';
import { type MonitorSource, ancestors, monitorAudible } from './monitor';

export const AUX_COUNT = 2;
export const AUX_LETTERS = ['A', 'B'] as const;
/** Farbcode der beiden Wege: Send-Knopf und Return-Kanal tragen dieselbe Farbe */
export const AUX_COLORS = ['#4f9fe0', '#e0a43c'] as const;

/** Send-Pegel in dB. SEND_MIN = zu (kein Signal, kein Rechenaufwand) */
export const SEND_MIN = -60;
export const SEND_MAX = 6;
/** Knopfstellung, bei der 0 dB liegt (wie die Marke am Aux-Poti) */
const UNITY_AT = 0.75;

export interface Send {
  /** Pegel in dB, SEND_MIN = zu */
  level: number;
  /** PRE: Abgriff vor dem Fader (z. B. für einen Hall, der beim Ausblenden stehen bleibt) */
  pre: boolean;
}

export interface AuxReturn {
  name: string;
  /** Fader in dB */
  volumeDb: number;
  mute: boolean;
  /** FX-Rack des Returns. Die Effekte hier stehen auf MIX 100 %. */
  fx: FxUnit[];
}

export function createSends(): Send[] {
  return Array.from({ length: AUX_COUNT }, () => ({ level: SEND_MIN, pre: false }));
}

/** Grundbestückung: A = Hallplatte, B = Bandecho */
export function createReturns(): AuxReturn[] {
  return [
    { name: 'PLATE', volumeDb: 0, mute: false, fx: [createUnit('reverb', { mix: 100 })] },
    { name: 'ECHO', volumeDb: 0, mute: false, fx: [createUnit('echo', { mix: 100 })] },
  ];
}

const num = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const round1 = (v: number) => Math.round(v * 10) / 10;

export function normalizeSends(raw: unknown): Send[] {
  const list = Array.isArray(raw) ? raw : [];
  return createSends().map((def, i) => {
    const x = (list[i] ?? {}) as Partial<Send>;
    return {
      level: round1(Math.min(SEND_MAX, Math.max(SEND_MIN, num(x.level, def.level)))),
      pre: x.pre === true,
    };
  });
}

/** Alte Sessions ohne Returns bekommen die Grundbestückung; ein leer geräumtes Rack bleibt leer. */
export function normalizeReturns(raw: unknown): AuxReturn[] {
  const list = Array.isArray(raw) ? raw : [];
  return createReturns().map((def, i) => {
    const x = list[i] as Partial<AuxReturn> | undefined;
    if (!x || typeof x !== 'object') return def;
    const v = x.volumeDb;
    return {
      name: typeof x.name === 'string' && x.name.trim() ? x.name.slice(0, 12) : def.name,
      // -Infinity (Fader ganz unten) ist erlaubt, in JSON wird daraus null
      volumeDb: v === null || v === -Infinity ? -Infinity : Math.min(12, num(v, def.volumeDb)),
      mute: x.mute === true,
      fx: normalizeRack(x.fx),
    };
  });
}

export function sendOpen(s: Send): boolean {
  return s.level > SEND_MIN;
}

export function sendGain(s: Send): number {
  return sendOpen(s) ? Math.pow(10, s.level / 20) : 0;
}

/** Knopfweg 0…1 → dB. Unten zu, bei 3/4 liegt 0 dB, ganz rechts +6 dB. */
export function sendFromNorm(n: number): number {
  const c = Math.min(1, Math.max(0, n));
  if (c <= 0.02) return SEND_MIN;
  if (c >= UNITY_AT) return round1(((c - UNITY_AT) / (1 - UNITY_AT)) * SEND_MAX);
  // Unterer Teil wie ein Audio-Poti: erst schnell aus der Stille, dann feiner Richtung 0 dB
  const f = c / UNITY_AT;
  return round1(Math.max(SEND_MIN + 0.1, 40 * Math.log10(f)));
}

export function sendToNorm(db: number): number {
  if (db <= SEND_MIN) return 0;
  if (db >= 0) return Math.min(1, UNITY_AT + (db / SEND_MAX) * (1 - UNITY_AT));
  return UNITY_AT * Math.pow(10, db / 40);
}

export function formatSend(db: number): string {
  if (db <= SEND_MIN) return 'OFF';
  return `${db > 0 ? '+' : ''}${db.toFixed(1)}`;
}

interface SendSource extends MonitorSource {
  sends: Send[];
  /** Send-Automation (siehe automation.ts), hier nur so weit wie nötig beschrieben */
  auto?: { mode: string; sendA: readonly { v: number }[]; sendB: readonly { v: number }[] };
}

/**
 * Kann der Send Signal schicken? Ohne Automation zählt der Knopf; mit wirksamer Send-Automation
 * die Linie: Sie muss irgendwo offen sein (dann bleibt der Weg die ganze Zeit eingesteckt).
 */
export function sendLive(t: SendSource, index: number): boolean {
  const lane = t.auto && t.auto.mode !== 'off' ? (index === 0 ? t.auto.sendA : t.auto.sendB) : null;
  if (lane && lane.length) return lane.some((p) => p.v > SEND_MIN);
  const s = t.sends[index];
  return s !== undefined && sendOpen(s);
}

/**
 * Bekommt der Return gerade Signal und ist er zu hören? Nur dann rechnet sein Rack.
 * Gemutete Kanäle (auch durch Solo anderer) schicken nichts, weder PRE noch POST.
 */
export function returnActive(tracks: readonly SendSource[], returns: readonly AuxReturn[], index: number): boolean {
  const r = returns[index];
  if (!r || r.mute || r.volumeDb <= -100) return false;
  return tracks.some((t) => monitorAudible(tracks, t) && sendLive(t, index));
}

/** Höchstens so viel Ausklang hängt der Export an (s) */
export const MAX_TAIL = 12;

/**
 * Wie lange die Session hinter dem letzten Clip noch ausklingt (Hall- und Echofahnen in Kanal-Racks,
 * Returns und auf der Summe). Der WAV-Export rendert so viel länger.
 */
export function mixTail(p: { bpm: number; tracks: readonly (SendSource & { fx: FxUnit[] })[]; returns: readonly AuxReturn[]; master: { fx: FxUnit[] } }): number {
  let tracks = 0;
  for (const t of p.tracks) {
    if (!monitorAudible(p.tracks, t)) continue;
    // Eine Spur im Routing-Ordner klingt zusätzlich durch dessen Rack aus (und das äußerer Routing-Ordner)
    const chain = ancestors(p.tracks, t) as (SendSource & { fx: FxUnit[]; bus?: boolean })[];
    tracks = Math.max(tracks, rackTail(t.fx, p.bpm) + chain.reduce((sum, f) => sum + (f.bus ? rackTail(f.fx, p.bpm) : 0), 0));
  }
  let returns = 0;
  p.returns.forEach((r, i) => {
    if (returnActive(p.tracks, p.returns, i)) returns = Math.max(returns, rackTail(r.fx, p.bpm));
  });
  return Math.min(MAX_TAIL, tracks + returns + rackTail(p.master.fx, p.bpm));
}
