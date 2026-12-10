import { describe, expect, it } from 'vitest';
import {
  audioValue,
  automationEvents,
  extractRange,
  formatAuto,
  fromNorm,
  normalizeAuto,
  pasteRange,
  staticValue,
  toNorm,
  valueAt,
  writePass,
} from '../src/automation';
import { SEND_MIN, returnActive, sendLive, sendToNorm } from '../src/auxsend';
import { createProject, createTrack, dbToGain, normalizeProject } from '../src/model';

const P = (t: number, v: number) => ({ t, v });

describe('Send-Automation: Werte', () => {
  it('statischer Wert ist der Knopf des Sends', () => {
    const t = createTrack(0);
    t.sends[1].level = -12;
    expect(staticValue(t, 'sendA')).toBe(SEND_MIN);
    expect(staticValue(t, 'sendB')).toBe(-12);
  });

  it('Linie ist in Knopfstellung gerade', () => {
    const lane = [P(0, SEND_MIN), P(2, 0)];
    const mid = valueAt(lane, 1, 'sendA', SEND_MIN);
    expect(toNorm('sendA', mid)).toBeCloseTo(sendToNorm(0) / 2, 5);
  });

  it('Norm hin und zurück, Grenzen', () => {
    expect(fromNorm('sendA', 0)).toBe(SEND_MIN);
    expect(fromNorm('sendB', 1)).toBe(6);
    expect(fromNorm('sendA', toNorm('sendA', -10))).toBeCloseTo(-10, 1);
  });

  it('Gain: zu = 0, sonst dB', () => {
    expect(audioValue('sendA', SEND_MIN)).toBe(0);
    expect(audioValue('sendB', -6)).toBeCloseTo(dbToGain(-6));
    expect(formatAuto('sendA', SEND_MIN)).toBe('OFF');
    expect(formatAuto('sendA', -3.04)).toBe('-3.0 dB');
  });

  it('Rampe wird in Gain-Schritten zerlegt und endet genau', () => {
    const ev = automationEvents([P(0, SEND_MIN), P(1, 0)], 'sendA', 0, Infinity);
    expect(ev.length).toBeGreaterThan(10);
    expect(ev[0]).toEqual({ t: 0, v: 0, ramp: false });
    expect(ev[ev.length - 1].v).toBeCloseTo(1);
    // monoton steigend
    for (let i = 1; i < ev.length; i++) expect(ev[i].v).toBeGreaterThanOrEqual(ev[i - 1].v);
  });

  it('Schreiben: Fahrt landet in der Linie und gleitet zum Knopfwert zurück', () => {
    const out = writePass([], [P(1, -20), P(2, -6)], 2, 'sendA', SEND_MIN);
    expect(out[0]).toEqual(P(0, SEND_MIN));
    expect(valueAt(out, 2, 'sendA', SEND_MIN)).toBeCloseTo(-6);
    expect(out[out.length - 1].v).toBe(SEND_MIN);
  });

  it('alte Sessions ohne Send-Linien laden leer, Werte werden begrenzt', () => {
    const a = normalizeAuto({ mode: 'touch', volume: [] });
    expect(a.sendA).toEqual([]);
    expect(a.sendB).toEqual([]);
    const b = normalizeAuto({ sendA: [P(0, -100), P(1, 20)] });
    expect(b.sendA).toEqual([P(0, SEND_MIN), P(1, 6)]);
    const p = normalizeProject(JSON.parse(JSON.stringify(createProject())));
    for (const t of p.tracks) expect(t.auto.sendB).toEqual([]);
  });
});

describe('Send-Automation: Returns', () => {
  it('Return rechnet, wenn die Linie irgendwo offen ist, auch bei zugedrehtem Knopf', () => {
    const p = createProject();
    const t = p.tracks[0];
    expect(returnActive(p.tracks, p.returns, 0)).toBe(false);
    t.auto.sendA = [P(0, SEND_MIN), P(4, -10)];
    expect(sendLive(t, 0)).toBe(true);
    expect(returnActive(p.tracks, p.returns, 0)).toBe(true);
    expect(returnActive(p.tracks, p.returns, 1)).toBe(false);
  });

  it('Linie ganz zu schaltet den Weg ab, auch wenn der Knopf offen ist', () => {
    const p = createProject();
    const t = p.tracks[0];
    t.sends[0].level = 0;
    t.auto.sendA = [P(0, SEND_MIN)];
    expect(returnActive(p.tracks, p.returns, 0)).toBe(false);
    // OFF: Linie wird ignoriert, der Knopf gilt
    t.auto.mode = 'off';
    expect(returnActive(p.tracks, p.returns, 0)).toBe(true);
  });
});

describe('Automation beim Duplizieren', () => {
  it('Stück ausschneiden: Anker an Anfang und Ende', () => {
    const lane = [P(0, 0), P(4, -40)];
    const piece = extractRange(lane, 1, 2, 'volume');
    expect(piece[0].t).toBe(0);
    expect(piece[piece.length - 1].t).toBe(1);
    expect(piece[0].v).toBeCloseTo(valueAt(lane, 1, 'volume', 0));
    expect(piece[1].v).toBeCloseTo(valueAt(lane, 2, 'volume', 0));
  });

  it('leere Linie bleibt leer', () => {
    expect(extractRange([], 0, 1, 'pan')).toEqual([]);
    expect(pasteRange([], [P(0, 1)], 3, 'pan')).toEqual([]);
  });

  it('Kopie ersetzt die Linie im Zielbereich, davor und danach bleibt sie', () => {
    // Pan: Clip 0…1 fährt von links nach rechts, danach steht Pan in der Mitte
    const lane = [P(0, -1), P(1, 1), P(1, 0)];
    const piece = extractRange(lane, 0, 1, 'pan');
    const out = pasteRange(lane, piece, 1, 'pan');
    expect(valueAt(out, 0.5, 'pan', 0)).toBeCloseTo(0);
    expect(valueAt(out, 1, 'pan', 0)).toBe(-1);
    expect(valueAt(out, 1.5, 'pan', 0)).toBeCloseTo(0);
    expect(valueAt(out, 1.999, 'pan', 0)).toBeCloseTo(1, 2);
    expect(valueAt(out, 2, 'pan', 0)).toBe(0);
    expect(valueAt(out, 5, 'pan', 0)).toBe(0);
  });

  it('×N: jede Kopie bekommt das Stück des Originals', () => {
    const lane = [P(0, 0), P(0.5, 1), P(1, 1), P(1, 0)];
    let out = lane.slice();
    const piece = extractRange(lane, 0, 1, 'mute');
    for (const at of [1, 2, 3]) out = pasteRange(out, piece, at, 'mute');
    for (const at of [0, 1, 2, 3]) {
      expect(valueAt(out, at + 0.25, 'mute', 0)).toBe(0);
      expect(valueAt(out, at + 0.75, 'mute', 0)).toBe(1);
    }
    expect(valueAt(out, 4.5, 'mute', 0)).toBe(0);
  });

  it('flache Strecken ergeben keine überflüssigen Punkte', () => {
    const lane = [P(0, -6), P(10, -6)];
    const out = pasteRange(lane, extractRange(lane, 1, 2, 'volume'), 3, 'volume');
    expect(out).toEqual([P(0, -6), P(10, -6)]);
  });
});
