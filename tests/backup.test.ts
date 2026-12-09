import { describe, expect, it } from 'vitest';
import { BackupError, decodeBackup, encodeBackup, referencedIds } from '../src/storage/backup';
import { createProject } from '../src/model';

function session() {
  const p = createProject();
  p.name = 'Probe ÄÖÜ';
  p.tracks[0].volumeDb = -Infinity;
  p.tracks[1].eq.hpf = 120;
  p.tracks[1].eq.bands[3].gain = 4.5;
  p.tracks[1].eq.bands[3].bell = true;
  p.tracks[2].eq.on = false;
  p.tracks[1].comp = { ...p.tracks[1].comp, on: true, preEq: true, ratio: 8, threshold: -30 };
  p.tracks[0].clips.push({ id: 'c1', bufferId: 'a1', name: 'Gitarre', start: 1, offset: 0, duration: 0.5 });
  p.tracks[2].clips.push({ id: 'c2', bufferId: 'a2', name: 'Bass', start: 0, offset: 0.1, duration: 0.2 });
  const a1 = { id: 'a1', sampleRate: 48000, channels: [Float32Array.from({ length: 1001 }, (_, i) => Math.sin(i / 7))] };
  const a2 = {
    id: 'a2',
    sampleRate: 44100,
    channels: [Float32Array.from({ length: 333 }, (_, i) => i / 333), Float32Array.from({ length: 333 }, (_, i) => -i / 333)],
  };
  return { p, audio: [a1, a2] };
}

describe('Backup', () => {
  it('stellt Projekt und Audio bitgenau wieder her', async () => {
    const { p, audio } = session();
    const blob = encodeBackup(p, audio, new Date('2026-12-09T12:00:00Z'));
    const back = await decodeBackup(blob);
    expect(back.created).toBe('2026-12-09T12:00:00.000Z');
    expect(back.project.name).toBe('Probe ÄÖÜ');
    expect(back.project.tracks[0].volumeDb).toBe(-999);
    expect(back.project.tracks[2].clips[0]).toEqual(p.tracks[2].clips[0]);
    expect(back.project.tracks[1].eq).toEqual(p.tracks[1].eq);
    expect(back.project.tracks[2].eq.on).toBe(false);
    expect(back.project.tracks[1].comp).toEqual(p.tracks[1].comp);
    expect(back.audio.map((a) => [a.id, a.sampleRate, a.channels.length])).toEqual([
      ['a1', 48000, 1],
      ['a2', 44100, 2],
    ]);
    expect(back.audio[0].channels[0]).toEqual(audio[0].channels[0]);
    expect(back.audio[1].channels[1]).toEqual(audio[1].channels[1]);
  });

  it('funktioniert auch ohne Aufnahmen', async () => {
    const p = createProject();
    const back = await decodeBackup(encodeBackup(p, []));
    expect(back.project.tracks).toHaveLength(4);
    expect(back.audio).toEqual([]);
  });

  it('lehnt fremde Dateien ab', async () => {
    await expect(decodeBackup(new Blob(['RIFF....WAVEfmt '.repeat(4)]))).rejects.toThrow('Keine FastDAW-Backup-Datei');
    await expect(decodeBackup(new Blob(['x']))).rejects.toBeInstanceOf(BackupError);
  });

  it('erkennt abgeschnittene Dateien', async () => {
    const { p, audio } = session();
    const blob = encodeBackup(p, audio);
    await expect(decodeBackup(blob.slice(0, blob.size - 4))).rejects.toThrow('Audiodaten fehlen');
    await expect(decodeBackup(blob.slice(0, 40))).rejects.toThrow('Header abgeschnitten');
  });

  it('meldet fehlende Aufnahmen', async () => {
    const { p, audio } = session();
    await expect(decodeBackup(encodeBackup(p, audio.slice(0, 1)))).rejects.toThrow('1 Aufnahme(n) fehlen');
  });

  it('referencedIds sammelt nur benutzte Buffer', () => {
    expect([...referencedIds(session().p)].sort()).toEqual(['a1', 'a2']);
  });
});
