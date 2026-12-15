import { describe, expect, it } from 'vitest';
import { baseName, formatDuration, formatSize, isAudioName, joinPath, memoryPlace, memoryTree, nativeFolder, sortItems, type Item } from '../src/browser/sources';
import { overview } from '../src/ui/filebrowser';

const f = (name: string, type = '') => new File([new Uint8Array(4)], name, { type });

describe('Dateibrowser-Quellen', () => {
  it('erkennt Audiodateien an der Endung', () => {
    expect(isAudioName('Kick.WAV')).toBe(true);
    expect(isAudioName('loop.aiff')).toBe(true);
    expect(isAudioName('notes.txt')).toBe(false);
    expect(isAudioName('wav')).toBe(false);
  });

  it('sortiert Ordner zuerst und Zahlen natürlich', () => {
    const it = (kind: 'dir' | 'file', name: string) => ({ kind, name, key: name }) as Item;
    const out = sortItems([it('file', 'Snare 10.wav'), it('dir', 'Loops'), it('file', 'snare 2.wav'), it('dir', 'Drums')]);
    expect(out.map((x) => x.name)).toEqual(['Drums', 'Loops', 'snare 2.wav', 'Snare 10.wav']);
  });

  it('baut aus webkitdirectory-Pfaden einen Baum ohne Nicht-Audio', async () => {
    const files = [
      { file: f('Kick.wav'), path: 'Samples/Drums/Kick.wav' },
      { file: f('Pad.flac'), path: 'Samples/Pad.flac' },
      { file: f('read.txt'), path: 'Samples/read.txt' },
      { file: f('ohne-endung', 'audio/mpeg'), path: 'Samples/ohne-endung' },
    ];
    const tree = memoryTree(files);
    expect([...tree.dirs.keys()]).toEqual(['Samples']);
    const place = memoryPlace('Samples', files, () => {});
    expect(place.name).toBe('Samples');
    const items = await place.folder.list();
    expect(items.map((x) => `${x.kind}:${x.name}`)).toEqual(['dir:Drums', 'file:ohne-endung', 'file:Pad.flac']);
    const drums = items[0];
    if (drums.kind !== 'dir') throw new Error();
    const kick = (await drums.list())[0];
    expect(kick.kind === 'file' && (await kick.read()).name).toBe('Kick.wav');
  });

  it('liest Ordner der Desktop-App über die nativen Befehle', async () => {
    const calls: string[] = [];
    const fs = {
      places: async () => [],
      list: async (p: string) => (calls.push(p), p.endsWith('Samples') ? [{ name: 'Kick.wav', dir: false, size: 5 }, { name: 'Drums', dir: true, size: 0 }] : []),
      read: async () => new Uint8Array([1, 2, 3]).buffer,
    };
    const root = nativeFolder(fs, 'C:\\Users\\D\\Samples');
    expect(root.name).toBe('Samples');
    const items = await root.list();
    expect(items.map((x) => x.name)).toEqual(['Drums', 'Kick.wav']);
    const kick = items[1];
    if (kick.kind !== 'file') throw new Error();
    expect(kick.key).toBe('fs:C:\\Users\\D\\Samples\\Kick.wav');
    expect((await kick.read()).size).toBe(3);
    if (items[0].kind === 'dir') await items[0].list();
    expect(calls).toEqual(['C:\\Users\\D\\Samples', 'C:\\Users\\D\\Samples\\Drums']);
  });

  it('Pfade und Anzeigen', () => {
    expect(joinPath('/home/d', 'x.wav')).toBe('/home/d/x.wav');
    expect(joinPath('/', 'media')).toBe('/media');
    expect(joinPath('D:\\', 'Samples')).toBe('D:\\Samples');
    expect(baseName('D:\\Samples\\Drums')).toBe('Drums');
    expect(formatSize(820_000)).toBe('820 KB');
    expect(formatSize(4_200_000)).toBe('4,2 MB');
    expect(formatDuration(0.5)).toBe('0,50 s');
    expect(formatDuration(75)).toBe('1:15');
  });

  it('Übersicht der Wellenform: min/max je Punkt über alle Kanäle', () => {
    const a = new Float32Array(1000).map((_, i) => (i < 500 ? 0.5 : -0.25));
    const b = new Float32Array(1000).fill(0);
    b[999] = 0.9;
    const o = overview({ length: 1000, numberOfChannels: 2, getChannelData: (c) => (c ? b : a) }, 4);
    expect([...o].map((v) => Math.round(v * 100) / 100)).toEqual([0, 0.5, 0, 0.5, -0.25, 0, -0.25, 0.9]);
  });
});
