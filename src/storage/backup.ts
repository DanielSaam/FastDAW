// Projekt-Backup als einzelne Datei (.fastdaw): Session-JSON plus alle Audiodaten verlustfrei.
//
// Aufbau (alle Zahlen little-endian):
//   8 Byte   Magic "FDAWBAK1"
//   4 Byte   Länge des JSON-Headers in Byte (uint32)
//   n Byte   JSON-Header (UTF-8), danach Nullbytes bis zur nächsten 4-Byte-Grenze
//   Rest     Rohdaten aller Kanäle als Float32, in der Reihenfolge von header.audio
import { type Project, clipBuffers } from '../model';

export const BACKUP_EXT = '.fastdaw';
const MAGIC = 'FDAWBAK1';
const VERSION = 1;

export interface AudioData {
  id: string;
  sampleRate: number;
  channels: Float32Array[];
}

interface AudioIndex {
  id: string;
  sampleRate: number;
  length: number;
  channels: number;
  /** Byte-Offset ab Beginn des Datenbereichs */
  offset: number;
}

interface Header {
  format: 'fastdaw-backup';
  version: number;
  created: string;
  project: Project;
  audio: AudioIndex[];
}

export class BackupError extends Error {}

/** -Infinity übersteht JSON nicht; wie in IndexedDB als -999 ablegen. */
function projectToJson(p: Project): Project {
  return JSON.parse(JSON.stringify(p, (_k, v) => (v === -Infinity ? -999 : v)));
}

/** Nur Audio, auf das ein Clip verweist, kommt ins Backup. */
export function referencedIds(p: Project): Set<string> {
  const ids = new Set<string>();
  for (const t of p.tracks) for (const c of t.clips) for (const id of clipBuffers(c)) ids.add(id);
  return ids;
}

export function encodeBackup(project: Project, audio: AudioData[], now = new Date()): Blob {
  const index: AudioIndex[] = [];
  const parts: BlobPart[] = [];
  let offset = 0;
  for (const a of audio) {
    const length = a.channels[0]?.length ?? 0;
    index.push({ id: a.id, sampleRate: a.sampleRate, length, channels: a.channels.length, offset });
    for (const ch of a.channels) {
      if (ch.length !== length) throw new BackupError(`Kanäle von ${a.id} sind unterschiedlich lang`);
      parts.push(ch as Float32Array<ArrayBuffer>);
      offset += ch.byteLength;
    }
  }
  const header: Header = {
    format: 'fastdaw-backup',
    version: VERSION,
    created: now.toISOString(),
    project: projectToJson(project),
    audio: index,
  };
  const json = new TextEncoder().encode(JSON.stringify(header));
  const pad = (4 - ((MAGIC.length + 4 + json.length) % 4)) % 4;
  const head = new Uint8Array(MAGIC.length + 4 + json.length + pad);
  head.set(new TextEncoder().encode(MAGIC), 0);
  new DataView(head.buffer).setUint32(MAGIC.length, json.length, true);
  head.set(json, MAGIC.length + 4);
  return new Blob([head, ...parts], { type: 'application/octet-stream' });
}

function validProject(p: unknown): p is Project {
  const x = p as Project;
  return (
    !!x &&
    typeof x.id === 'string' &&
    Array.isArray(x.tracks) &&
    x.tracks.every(
      (t) =>
        typeof t.id === 'string' &&
        Array.isArray(t.clips) &&
        t.clips.every((c) => typeof c.bufferId === 'string' && [c.start, c.offset, c.duration].every(Number.isFinite)),
    )
  );
}

export async function decodeBackup(file: Blob): Promise<{ project: Project; audio: AudioData[]; created: string }> {
  if (file.size < MAGIC.length + 4) throw new BackupError('Datei ist zu klein für ein FastDAW-Backup');
  const start = new Uint8Array(await file.slice(0, MAGIC.length + 4).arrayBuffer());
  if (new TextDecoder().decode(start.subarray(0, MAGIC.length)) !== MAGIC) {
    throw new BackupError('Keine FastDAW-Backup-Datei');
  }
  const jsonLen = new DataView(start.buffer).getUint32(MAGIC.length, true);
  const jsonEnd = MAGIC.length + 4 + jsonLen;
  if (jsonEnd > file.size) throw new BackupError('Backup ist beschädigt (Header abgeschnitten)');
  let header: Header;
  try {
    header = JSON.parse(await file.slice(MAGIC.length + 4, jsonEnd).text());
  } catch {
    throw new BackupError('Backup ist beschädigt (Header unlesbar)');
  }
  if (header.format !== 'fastdaw-backup') throw new BackupError('Keine FastDAW-Backup-Datei');
  if (header.version > VERSION) throw new BackupError('Backup stammt aus einer neueren FastDAW-Version');
  if (!validProject(header.project)) throw new BackupError('Backup enthält kein gültiges Projekt');
  const dataStart = jsonEnd + ((4 - (jsonEnd % 4)) % 4);
  const audio: AudioData[] = [];
  for (const a of header.audio) {
    const bytes = a.length * 4;
    const from = dataStart + a.offset;
    if (from + bytes * a.channels > file.size) throw new BackupError('Backup ist beschädigt (Audiodaten fehlen)');
    const channels: Float32Array[] = [];
    for (let c = 0; c < a.channels; c++) {
      const buf = await file.slice(from + c * bytes, from + (c + 1) * bytes).arrayBuffer();
      channels.push(new Float32Array(buf));
    }
    audio.push({ id: a.id, sampleRate: a.sampleRate, channels });
  }
  const have = new Set(audio.map((a) => a.id));
  const missing = [...referencedIds(header.project)].filter((id) => !have.has(id));
  if (missing.length) throw new BackupError(`Backup unvollständig: ${missing.length} Aufnahme(n) fehlen`);
  return { project: header.project, audio, created: header.created };
}
