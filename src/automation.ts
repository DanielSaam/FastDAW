// Spur-Automation für Lautstärke, Pan und Mute, angelehnt an Pro Tools.
//
// Jede Spur hat pro Parameter eine Linie aus Breakpoints (Zeit in s auf der Timeline, Wert in
// den Einheiten des Reglers: dB, -1…+1, 0/1) und einen Automationsmodus:
//
//   OFF    Linie wird ignoriert, Fader und Knöpfe gelten wie ohne Automation
//   READ   Wiedergabe folgt der Linie, Anfassen schreibt nichts
//   TOUCH  schreibt, solange ein Regler angefasst ist, danach gleitet er zur Linie zurück
//   LATCH  wie TOUCH, hält nach dem Loslassen aber den letzten Wert bis Stop
//   WRITE  schreibt ab Play den ganzen Durchlauf, danach wechselt die Spur auf TOUCH
//
// Eine leere Linie heißt: keine Automation, es gilt der statische Wert der Spur. Die Lautstärke
// wird in Fader-Position interpoliert (gerade Linien im Edit-Fenster, klingt wie eine
// Fader-Fahrt), Pan linear, Mute springt.
//
// Reine Logik ohne Web Audio und DOM, damit testbar. Audio: audio/automation.ts.
import { faderDbToPos, faderPosToDb } from './fader';
import { type Project, type Track, dbToGain } from './model';

export type AutoParam = 'volume' | 'pan' | 'mute';
export const AUTO_PARAMS: readonly AutoParam[] = ['volume', 'pan', 'mute'];

export type AutoMode = 'off' | 'read' | 'touch' | 'latch' | 'write';
export const AUTO_MODES: readonly AutoMode[] = ['off', 'read', 'touch', 'latch', 'write'];

export interface AutoPoint {
  /** Timeline-Position in s */
  t: number;
  /** Wert: dB (Volume), -1…+1 (Pan), 0/1 (Mute, 1 = stumm) */
  v: number;
}

export interface TrackAuto {
  mode: AutoMode;
  volume: AutoPoint[];
  pan: AutoPoint[];
  mute: AutoPoint[];
}

/** Unterster gespeicherter Lautstärkewert, entspricht -∞ (Fader ganz unten) */
export const VOL_MIN = -130;
export const VOL_MAX = 12;

/** "AutoMatch": So lange gleitet ein Regler nach dem Loslassen (TOUCH) zur alten Linie zurück. */
export const AUTOMATCH = 0.25;

/** Ausblendzeit (s) beim Umschalten von Mute, damit es nicht knackt */
export const MUTE_RAMP = 0.004;

export function createAuto(): TrackAuto {
  // Neue Spuren stehen wie in Pro Tools auf READ
  return { mode: 'read', volume: [], pan: [], mute: [] };
}

export function clampValue(param: AutoParam, v: number): number {
  if (!Number.isFinite(v)) return param === 'volume' && v < 0 ? VOL_MIN : 0;
  if (param === 'volume') return Math.min(VOL_MAX, Math.max(VOL_MIN, v));
  if (param === 'pan') return Math.min(1, Math.max(-1, v));
  return v >= 0.5 ? 1 : 0;
}

function normalizeLane(raw: unknown, param: AutoParam): AutoPoint[] {
  if (!Array.isArray(raw)) return [];
  const out: AutoPoint[] = [];
  for (const p of raw as Partial<AutoPoint>[]) {
    if (!p || typeof p.t !== 'number' || !Number.isFinite(p.t) || typeof p.v !== 'number') continue;
    out.push({ t: Math.max(0, p.t), v: clampValue(param, p.v) });
  }
  return sortPoints(out);
}

export function normalizeAuto(raw: unknown): TrackAuto {
  const a = (raw ?? {}) as Partial<TrackAuto>;
  return {
    mode: AUTO_MODES.includes(a.mode as AutoMode) ? (a.mode as AutoMode) : 'read',
    volume: normalizeLane(a.volume, 'volume'),
    pan: normalizeLane(a.pan, 'pan'),
    mute: normalizeLane(a.mute, 'mute'),
  };
}

/** Stabil nach Zeit sortieren (gleiche Zeiten behalten ihre Reihenfolge: ein Sprung). */
function sortPoints(pts: AutoPoint[]): AutoPoint[] {
  return pts.map((p, i) => ({ p, i })).sort((a, b) => a.p.t - b.p.t || a.i - b.i).map((x) => x.p);
}

// ---------- Werteraum für Interpolation und Darstellung ----------

/** Wert → 0…1 (unten…oben in der Automationsspur) */
export function toNorm(param: AutoParam, v: number): number {
  if (param === 'volume') return faderDbToPos(v);
  if (param === 'pan') return (1 - v) / 2; // oben = links, wie in Pro Tools
  return v >= 0.5 ? 0 : 1; // oben = Ton an, unten = stumm
}

export function fromNorm(param: AutoParam, n: number): number {
  const x = Math.min(1, Math.max(0, n));
  if (param === 'volume') return clampValue('volume', faderPosToDb(x));
  if (param === 'pan') return Math.round((1 - 2 * x) * 100) / 100;
  return x < 0.5 ? 1 : 0;
}

/** Statischer Wert der Spur (gilt ohne Automation). */
export function staticValue(t: Track, param: AutoParam): number {
  if (param === 'volume') return clampValue('volume', t.volumeDb);
  if (param === 'pan') return t.pan;
  return t.mute ? 1 : 0;
}

/** Index des letzten Punkts mit p.t <= t, -1 wenn keiner. */
function indexAt(pts: readonly AutoPoint[], t: number): number {
  let lo = 0, hi = pts.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (pts[mid].t <= t) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

/** Wert der Linie an Position t. Leere Linie → fallback (statischer Wert). */
export function valueAt(pts: readonly AutoPoint[], t: number, param: AutoParam, fallback: number): number {
  if (!pts.length) return fallback;
  const i = indexAt(pts, t);
  if (i < 0) return pts[0].v;
  if (i === pts.length - 1 || param === 'mute') return pts[i].v;
  const a = pts[i], b = pts[i + 1];
  const f = b.t > a.t ? (t - a.t) / (b.t - a.t) : 1;
  if (param === 'pan') return a.v + (b.v - a.v) * f;
  const na = toNorm(param, a.v), nb = toNorm(param, b.v);
  return fromNormExact(na + (nb - na) * f);
}

/** Wie fromNorm('volume'), aber ohne Rundung (für die Interpolation). */
function fromNormExact(n: number): number {
  return clampValue('volume', faderPosToDb(n));
}

/** Ist die Automation dieses Parameters wirksam (Modus nicht OFF, Linie nicht leer)? */
export function autoOn(t: Track, param: AutoParam): boolean {
  const a = t.auto;
  return !!a && a.mode !== 'off' && a[param].length > 0;
}

/** Kann der Modus der Spur gerade schreiben? (nur während der Wiedergabe) */
export function writes(mode: AutoMode): boolean {
  return mode === 'touch' || mode === 'latch' || mode === 'write';
}

/**
 * Hörbarkeit ohne Mute-Automation: Mute der Spur zählt nur, wenn die Mute-Linie nicht wirkt.
 * Solo bleibt unverändert (wie in Pro Tools ist Solo nicht automatisierbar).
 */
export function audibleStatic(p: Project, t: Track): boolean {
  const anySolo = p.tracks.some((x) => x.solo);
  const muted = autoOn(t, 'mute') ? false : t.mute;
  return !muted && (!anySolo || t.solo);
}

// ---------- Ausdünnen und Schreiben ----------

/** Toleranz beim Ausdünnen, im Werteraum von toNorm (1,2 % Fader-Weg, um 0 dB rund 1 dB) */
const THIN_TOL = 0.012;

/**
 * Dünnt eine geschriebene Fahrt aus (Ramer-Douglas-Peucker im Werteraum der Spur), wie
 * "Automation Thinning" in Pro Tools. Endpunkte bleiben, Mute behält nur die Wechsel.
 */
export function thin(pts: AutoPoint[], param: AutoParam, tol = THIN_TOL): AutoPoint[] {
  if (pts.length <= 2) return pts.slice();
  if (param === 'mute') {
    const out = [pts[0]];
    for (const p of pts.slice(1)) if (p.v !== out[out.length - 1].v) out.push(p);
    return out;
  }
  const n = pts.map((p) => toNorm(param, p.v));
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack: [number, number][] = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    let worst = -1, dmax = tol;
    const dt = pts[b].t - pts[a].t;
    for (let i = a + 1; i < b; i++) {
      const f = dt > 0 ? (pts[i].t - pts[a].t) / dt : 0;
      const d = Math.abs(n[i] - (n[a] + (n[b] - n[a]) * f));
      if (d > dmax) {
        dmax = d;
        worst = i;
      }
    }
    if (worst > 0) {
      keep[worst] = 1;
      stack.push([a, worst], [worst, b]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}

/**
 * Übernimmt eine geschriebene Fahrt in die Linie. `pts` sind die Werte während der Fahrt (der
 * erste liegt am Anfang), `to` ihr Ende. Was vorher im Bereich lag, wird ersetzt; danach gleitet
 * die Linie in `glide` Sekunden zur alten Automation zurück (Mute springt sofort zurück).
 * Bei leerer Linie gilt der statische Wert als alte Automation.
 */
export function writePass(
  lane: readonly AutoPoint[],
  pts: readonly AutoPoint[],
  to: number,
  param: AutoParam,
  fallback: number,
  glide = AUTOMATCH,
): AutoPoint[] {
  if (!pts.length) return lane.slice();
  const from = pts[0].t;
  to = Math.max(to, pts[pts.length - 1].t);
  const g = param === 'mute' ? 0 : glide;
  const back = to + g;
  const old = valueAt(lane, back, param, fallback);
  const before = lane.length ? lane.filter((p) => p.t < from) : from > 0 ? [{ t: 0, v: fallback }] : [];
  const after = lane.filter((p) => p.t > back);
  const written = thin(
    pts.filter((p) => p.t >= from && p.t <= to).map((p) => ({ t: p.t, v: clampValue(param, p.v) })),
    param,
  );
  const last = written[written.length - 1].v;
  if (written[written.length - 1].t < to) written.push({ t: to, v: last });
  const tail = after.length || lane.length || old !== last ? [{ t: back, v: old }] : [];
  const out = dedupe([...before, ...written, ...tail, ...after]);
  // Mute: ein Punkt ohne Wechsel trägt nichts bei
  return param === 'mute' ? out.filter((p, i) => i === 0 || p.v !== out[i - 1].v) : out;
}

/** Entfernt Punkte, die nichts beitragen (gleiche Zeit und gleicher Wert doppelt). */
function dedupe(pts: AutoPoint[]): AutoPoint[] {
  const out: AutoPoint[] = [];
  for (const p of pts) {
    const prev = out[out.length - 1];
    if (prev && Math.abs(prev.t - p.t) < 1e-6 && prev.v === p.v) continue;
    out.push(p);
  }
  return out;
}

/** Punkte im Bereich [from, to] löschen (z. B. Linie im Loop-Bereich leeren). */
export function clearRange(lane: readonly AutoPoint[], from: number, to: number): AutoPoint[] {
  return lane.filter((p) => p.t < from || p.t > to);
}

/** Fügt einen Punkt ein und gibt seinen Index zurück (bei gleicher Zeit hinter die vorhandenen). */
export function insertPoint(lane: AutoPoint[], p: AutoPoint): number {
  const i = indexAt(lane, p.t) + 1;
  lane.splice(i, 0, p);
  return i;
}

// ---------- Planung für Web Audio ----------

/** Ein Ereignis für AudioParam: Wert setzen oder linear dorthin rampen (Zeit auf der Timeline). */
export interface AutoEvent {
  t: number;
  v: number;
  ramp: boolean;
}

/** Wert eines Parameters in AudioParam-Einheiten: Gain (Volume), -1…+1 (Pan), Gain des Mute-Glieds. */
export function audioValue(param: AutoParam, v: number): number {
  if (param === 'volume') return dbToGain(v <= VOL_MIN ? -Infinity : v);
  if (param === 'pan') return v;
  return v >= 0.5 ? 0 : 1;
}

/** So fein wird eine Lautstärkerampe zerlegt (Schritt in Fader-Position) */
const VOL_STEP = 0.01;

/**
 * Wandelt den Abschnitt [from, to) der Linie in AudioParam-Ereignisse. Das erste setzt den Wert
 * bei `from`, danach folgen Rampen zu jedem Punkt; bei endlichem `to` endet die Folge mit dem
 * Wert dort. Volume-Rampen werden zerlegt, weil die Linie in Fader-Position gerade ist, eine
 * Gain-Rampe aber linear in der Amplitude wäre. Mute schaltet mit kurzer Blende.
 */
export function automationEvents(lane: readonly AutoPoint[], param: AutoParam, from: number, to: number): AutoEvent[] {
  const at = (t: number) => audioValue(param, valueAt(lane, t, param, 0));
  const ev: AutoEvent[] = [{ t: from, v: at(from), ramp: false }];
  if (!lane.length) return ev;
  const start = indexAt(lane, from) + 1;
  let prevT = from;
  let prevV = valueAt(lane, from, param, 0);
  for (let i = start; i < lane.length && lane[i].t < to; i++) {
    const p = lane[i];
    if (param === 'mute') {
      if (p.v !== prevV) {
        ev.push({ t: Math.max(prevT, p.t - MUTE_RAMP), v: audioValue(param, prevV), ramp: false });
        ev.push({ t: p.t, v: audioValue(param, p.v), ramp: true });
      }
    } else if (param === 'volume') {
      const na = toNorm(param, prevV), nb = toNorm(param, p.v);
      const steps = Math.min(64, Math.max(1, Math.ceil(Math.abs(nb - na) / VOL_STEP)));
      if (p.t <= prevT) ev.push({ t: p.t, v: audioValue(param, p.v), ramp: false });
      else
        for (let k = 1; k <= steps; k++) {
          const f = k / steps;
          ev.push({ t: prevT + (p.t - prevT) * f, v: audioValue(param, k === steps ? p.v : fromNormExact(na + (nb - na) * f)), ramp: true });
        }
    } else {
      ev.push({ t: p.t, v: p.v, ramp: p.t > prevT });
    }
    prevT = p.t;
    prevV = p.v;
  }
  if (Number.isFinite(to) && param !== 'mute') {
    const end = valueAt(lane, to, param, 0);
    if (end !== prevV || prevT < to) {
      if (param === 'volume' && prevT < to) {
        const na = toNorm(param, prevV), nb = toNorm(param, end);
        const steps = Math.min(64, Math.max(1, Math.ceil(Math.abs(nb - na) / VOL_STEP)));
        for (let k = 1; k <= steps; k++) {
          const f = k / steps;
          ev.push({ t: prevT + (to - prevT) * f, v: audioValue(param, k === steps ? end : fromNormExact(na + (nb - na) * f)), ramp: true });
        }
      } else ev.push({ t: to, v: audioValue(param, end), ramp: true });
    }
  }
  return ev;
}

/** Kurzform für Anzeigen: Wert als Text (dB, Pan, Mute). */
export function formatAuto(param: AutoParam, v: number): string {
  if (param === 'volume') {
    if (v <= -100) return '-∞ dB';
    const r = Math.round(v * 10) / 10;
    return `${r > 0 ? '+' : ''}${r.toFixed(1)} dB`;
  }
  if (param === 'pan') {
    const n = Math.round(Math.abs(v) * 100);
    return n === 0 ? '<C>' : v < 0 ? `<${n}` : `${n}>`;
  }
  return v >= 0.5 ? 'MUTE' : 'AN';
}

export const AUTO_PARAM_LABEL: Record<AutoParam, string> = { volume: 'VOLUME', pan: 'PAN', mute: 'MUTE' };
export const AUTO_MODE_LABEL: Record<AutoMode, string> = { off: 'OFF', read: 'READ', touch: 'TOUCH', latch: 'LATCH', write: 'WRITE' };
