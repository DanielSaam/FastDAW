import { describe, expect, it } from 'vitest';
import {
  AUX_COUNT,
  MAX_TAIL,
  SEND_MAX,
  SEND_MIN,
  createSends,
  formatSend,
  mixTail,
  normalizeReturns,
  normalizeSends,
  returnActive,
  sendFromNorm,
  sendGain,
  sendOpen,
  sendToNorm,
} from '../src/auxsend';
import { ECHO_MAX_DELAY, ECHO_MAX_TAIL, ECHO_SYNC, echoTail, echoTime } from '../src/fx/echo';
import { createUnit, fxDef, rackTail } from '../src/fx/registry';
import { MAX_IR_SECONDS, REVERB_TYPES, decayEnvelope, generateIr, irLength } from '../src/fx/reverbir';
import { createProject, createTrack, normalizeProject, type Project } from '../src/model';

const SR = 48000;
const rms = (d: Float32Array, from: number, to: number) => {
  let s = 0;
  for (let i = from; i < to; i++) s += d[i] * d[i];
  return Math.sqrt(s / (to - from));
};

describe('AUX-Sends: Daten', () => {
  it('neue Spur: beide Sends zu, POST Fader', () => {
    const t = createTrack(0);
    expect(t.sends).toHaveLength(AUX_COUNT);
    for (const s of t.sends) {
      expect(sendOpen(s)).toBe(false);
      expect(sendGain(s)).toBe(0);
      expect(s.pre).toBe(false);
    }
  });

  it('neue Session: Return A mit Hall, Return B mit Echo, beide 100 % wet', () => {
    const r = createProject().returns;
    expect(r.map((x) => x.fx[0].type)).toEqual(['reverb', 'echo']);
    for (const x of r) {
      expect(x.fx[0].params.mix).toBe(100);
      expect(x.mute).toBe(false);
      expect(x.volumeDb).toBe(0);
    }
  });

  it('alte Session ohne Sends und Returns bekommt die Grundstellung', () => {
    const old = createProject() as Partial<Project>;
    delete old.returns;
    for (const t of old.tracks!) delete (t as Partial<typeof t>).sends;
    const p = normalizeProject(JSON.parse(JSON.stringify(old)));
    expect(p.returns.map((x) => x.fx[0]?.type)).toEqual(['reverb', 'echo']);
    for (const t of p.tracks) expect(t.sends).toEqual(createSends());
  });

  it('Session übersteht Speichern und Laden (JSON wie im Backup)', () => {
    const p = createProject();
    p.tracks[0].sends[0] = { level: -6, pre: true };
    p.tracks[1].sends[1] = { level: 3.5, pre: false };
    p.returns[0].volumeDb = -4;
    p.returns[0].fx[0].params.decay = 4;
    p.returns[1].mute = true;
    p.returns[1].name = 'SLAP';
    p.returns[1].fx[0].params.sync = 2;
    const back = normalizeProject(JSON.parse(JSON.stringify(p)));
    expect(back.tracks.map((t) => t.sends)).toEqual(p.tracks.map((t) => t.sends));
    expect(back.returns).toEqual(p.returns);
  });

  it('kaputte Werte werden repariert', () => {
    expect(normalizeSends([{ level: 99, pre: 'ja' }, null])).toEqual([
      { level: SEND_MAX, pre: false },
      { level: SEND_MIN, pre: false },
    ]);
    expect(normalizeSends('quatsch')).toEqual(createSends());
    const r = normalizeReturns([{ name: '', volumeDb: 'laut', mute: 1, fx: [{ type: 'gibtsnicht' }] }]);
    expect(r[0].name).toBe('PLATE');
    expect(r[0].volumeDb).toBe(0);
    expect(r[0].mute).toBe(false);
    // Ein leer geräumtes Rack bleibt leer, der fehlende zweite Return bekommt sein Echo
    expect(r[0].fx).toEqual([]);
    expect(r[1].fx[0].type).toBe('echo');
  });

  it('Return-Fader ganz unten übersteht JSON (dort wird -Infinity zu null)', () => {
    const p = createProject();
    p.returns[0].volumeDb = -Infinity;
    expect(normalizeProject(JSON.parse(JSON.stringify(p))).returns[0].volumeDb).toBe(-Infinity);
  });
});

describe('AUX-Sends: Knopf', () => {
  it('ganz links zu, bei drei Viertel 0 dB, ganz rechts +6 dB', () => {
    expect(sendFromNorm(0)).toBe(SEND_MIN);
    expect(sendFromNorm(0.75)).toBe(0);
    expect(sendFromNorm(1)).toBe(SEND_MAX);
    expect(sendToNorm(SEND_MIN)).toBe(0);
    expect(sendToNorm(0)).toBeCloseTo(0.75);
    expect(sendToNorm(SEND_MAX)).toBe(1);
  });

  it('Knopfweg ist monoton und kommt beim Zurückrechnen wieder an', () => {
    let last = -Infinity;
    for (let n = 0; n <= 1.0001; n += 0.01) {
      const db = sendFromNorm(n);
      expect(db).toBeGreaterThanOrEqual(last);
      last = db;
      if (db > SEND_MIN) expect(sendFromNorm(sendToNorm(db))).toBeCloseTo(db, 0);
    }
  });

  it('Pegel und Beschriftung', () => {
    expect(sendGain({ level: 0, pre: false })).toBe(1);
    expect(sendGain({ level: -6, pre: false })).toBeCloseTo(0.501, 3);
    expect(formatSend(SEND_MIN)).toBe('OFF');
    expect(formatSend(-6)).toBe('-6.0');
    expect(formatSend(3)).toBe('+3.0');
  });
});

describe('AUX-Returns: rechnen nur, wenn nötig', () => {
  const setup = () => {
    const p = createProject();
    p.tracks[0].sends[0].level = -6;
    return p;
  };
  const active = (p: Project, i: number) => returnActive(p.tracks, p.returns, i);

  it('ohne offenen Send rechnet kein Return', () => {
    const p = createProject();
    expect(active(p, 0)).toBe(false);
    expect(active(p, 1)).toBe(false);
  });

  it('ein offener Send weckt nur seinen Return', () => {
    const p = setup();
    expect(active(p, 0)).toBe(true);
    expect(active(p, 1)).toBe(false);
  });

  it('gemuteter Return oder Fader ganz unten: aus', () => {
    const p = setup();
    p.returns[0].mute = true;
    expect(active(p, 0)).toBe(false);
    p.returns[0].mute = false;
    p.returns[0].volumeDb = -Infinity;
    expect(active(p, 0)).toBe(false);
  });

  it('gemuteter Kanal schickt nichts, auch nicht durch Solo eines anderen', () => {
    const p = setup();
    p.tracks[0].mute = true;
    expect(active(p, 0)).toBe(false);
    p.tracks[0].mute = false;
    p.tracks[1].solo = true;
    expect(active(p, 0)).toBe(false);
    p.tracks[0].solo = true;
    expect(active(p, 0)).toBe(true);
  });
});

describe('Hall: Impulsantwort', () => {
  it('Länge folgt der Nachhallzeit und ist gedeckelt', () => {
    expect(irLength(2, SR)).toBe(Math.ceil(2.25 * SR));
    expect(irLength(100, SR)).toBe(MAX_IR_SECONDS * SR);
    expect(irLength(0, SR)).toBe(Math.ceil(0.2 * SR));
  });

  it('Hüllkurve: nach der Nachhallzeit 60 dB leiser', () => {
    expect(decayEnvelope(0, 2)).toBe(1);
    expect(20 * Math.log10(decayEnvelope(2, 2))).toBeCloseTo(-60);
  });

  for (const [type, name] of REVERB_TYPES.entries()) {
    it(`${name}: klingt ab, bleibt endlich, links und rechts verschieden`, () => {
      const decay = 1.5;
      const [l, r] = generateIr(type, decay, SR);
      expect(l.length).toBe(irLength(decay, SR));
      expect(r.length).toBe(l.length);
      for (const d of [l, r]) for (const v of d) expect(Number.isFinite(v)).toBe(true);
      // Pegel fällt: Anfang lauter als Mitte, Mitte lauter als Ende
      const early = rms(l, Math.round(0.05 * SR), Math.round(0.25 * SR));
      const mid = rms(l, Math.round(0.6 * SR), Math.round(0.8 * SR));
      const late = rms(l, Math.round(1.3 * SR), Math.round(1.5 * SR));
      expect(early).toBeGreaterThan(mid * 3);
      expect(mid).toBeGreaterThan(late * 3);
      // Unkorreliert, damit der Hall breit ist
      let same = 0;
      for (let i = 0; i < 4000; i++) if (l[i + 2000] === r[i + 2000]) same++;
      expect(same).toBeLessThan(40);
    });
  }

  it('gleiche Einstellung ergibt dieselbe Impulsantwort (Export klingt wie live)', () => {
    const a = generateIr(0, 1, SR)[0];
    const b = generateIr(0, 1, SR)[0];
    expect(Array.from(a.subarray(0, 2000))).toEqual(Array.from(b.subarray(0, 2000)));
  });

  it('längere Nachhallzeit hält den Pegel länger', () => {
    const short = generateIr(0, 0.5, SR)[0];
    const long = generateIr(0, 3, SR)[0];
    const at = (d: Float32Array) => rms(d, Math.round(0.4 * SR), Math.round(0.5 * SR));
    expect(at(long)).toBeGreaterThan(at(short) * 5);
  });
});

describe('Bandecho', () => {
  const params = () => ({ ...createUnit('echo').params });

  it('freie Zeit kommt vom Knopf', () => {
    expect(echoTime({ ...params(), time: 375 }, 120)).toBeCloseTo(0.375);
  });

  it('SYNC rastet auf Notenwerte zum Tempo', () => {
    const idx = (label: string) => ECHO_SYNC.findIndex((s) => s.label === label);
    expect(echoTime({ ...params(), sync: idx('1/4') }, 120)).toBeCloseTo(0.5);
    expect(echoTime({ ...params(), sync: idx('1/8') }, 120)).toBeCloseTo(0.25);
    expect(echoTime({ ...params(), sync: idx('1/8.') }, 120)).toBeCloseTo(0.375);
    expect(echoTime({ ...params(), sync: idx('1/16') }, 90)).toBeCloseTo(60 / 90 / 4);
  });

  it('Zeit bleibt im Bereich der Verzögerung, auch bei sehr langsamem Tempo', () => {
    expect(echoTime({ ...params(), sync: 1 }, 20)).toBeLessThan(ECHO_MAX_DELAY);
    expect(echoTime({ ...params(), time: 0 }, 120)).toBeGreaterThan(0);
  });

  it('Ausklang wächst mit REPEAT und ist gedeckelt', () => {
    const p = params();
    const t = (feedback: number) => echoTail({ ...p, time: 400, feedback }, 120);
    expect(t(0)).toBeCloseTo(0.4);
    expect(t(50)).toBeCloseTo(0.4 * 10);
    expect(t(30)).toBeLessThan(t(60));
    expect(t(110)).toBe(ECHO_MAX_TAIL);
    expect(echoTail({ ...p, mix: 0 }, 120)).toBe(0);
  });
});

describe('Ausklang im Export', () => {
  it('Rack: nur eingeschaltete Module zählen', () => {
    const verb = createUnit('reverb', { decay: 3, predelay: 100 });
    expect(rackTail([verb], 120)).toBeCloseTo(3.1);
    expect(rackTail([{ ...verb, on: false }], 120)).toBe(0);
    expect(rackTail([createUnit('tape')], 120)).toBe(0);
    expect(fxDef('reverb')!.tail).toBeTypeOf('function');
  });

  it('ohne offene Sends kein Ausklang, mit Send die Hallfahne', () => {
    const p = createProject();
    expect(mixTail(p)).toBe(0);
    p.tracks[0].sends[0].level = 0;
    expect(mixTail(p)).toBeCloseTo(p.returns[0].fx[0].params.decay + p.returns[0].fx[0].params.predelay / 1000);
    p.returns[0].mute = true;
    expect(mixTail(p)).toBe(0);
  });

  it('Hall als Insert auf einer Spur zählt mit, insgesamt gedeckelt', () => {
    const p = createProject();
    p.tracks[2].fx.push(createUnit('reverb', { decay: 2, predelay: 0 }));
    expect(mixTail(p)).toBeCloseTo(2);
    p.tracks[2].mute = true;
    expect(mixTail(p)).toBe(0);
    p.tracks[2].mute = false;
    p.tracks[0].sends[1].level = 0;
    p.returns[1].fx[0].params.feedback = 110;
    p.master.fx.push(createUnit('reverb', { decay: 8 }));
    expect(mixTail(p)).toBe(MAX_TAIL);
  });
});
