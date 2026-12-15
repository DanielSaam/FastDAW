// Woher der Dateibrowser seine Dateien holt. Alle Quellen sehen gleich aus (Ordner mit Unterordnern
// und Audiodateien), die Oberfläche (ui/filebrowser.ts) kennt nur diese Schnittstelle:
//  - Bibliothek: eigener Ordner der App im Browser-Speicher (OPFS). Geht auf jedem Handy, Dateien
//    und ganze Ordner werden einmal hineinkopiert und sind danach immer da.
//  - Verknüpfte Ordner: echte Ordner auf der Festplatte (File System Access, Chrome/Edge am Rechner
//    und neuere Chrome-Versionen auf Android). Der Zugriff bleibt gespeichert, nach einem Neustart
//    fragt der Browser beim ersten Antippen einmal nach.
//  - Desktop-App: das ganze Dateisystem über die Tauri-Befehle in src-tauri/src/files.rs.
//  - Ohne OPFS-Schreibzugriff (alte Browser): gewählte Ordner nur bis zum Schließen der App.

/** Endungen, die decodeAudioData in Chrome/Firefox/WebView lesen kann (wie AUDIO_EXT in files.rs) */
export const AUDIO_EXT = ['wav', 'wave', 'aif', 'aiff', 'mp3', 'ogg', 'oga', 'opus', 'flac', 'm4a', 'aac', 'webm'];

export function isAudioName(name: string): boolean {
  const m = /\.([^.]+)$/.exec(name);
  return !!m && AUDIO_EXT.includes(m[1].toLowerCase());
}

function isAudioFile(f: File): boolean {
  return isAudioName(f.name) || f.type.startsWith('audio/');
}

export interface FileItem {
  kind: 'file';
  name: string;
  /** Eindeutig über alle Quellen (Cache für Dauer/Wellenform) */
  key: string;
  size?: number;
  read(): Promise<File>;
  /** Nur in der Bibliothek: Datei löschen */
  remove?(): Promise<void>;
}

export interface FolderItem {
  kind: 'dir';
  name: string;
  key: string;
  list(): Promise<Item[]>;
  remove?(): Promise<void>;
  /** Bibliothek: Dateien hineinkopieren (relativer Pfad je Datei, z. B. aus webkitdirectory) */
  add?(files: { file: File; path: string }[], progress?: (done: number, total: number) => void): Promise<number>;
}

export type Item = FileItem | FolderItem;

export type PlaceKind = 'library' | 'linked' | 'native' | 'favorite' | 'memory';

export interface Place {
  id: string;
  name: string;
  kind: PlaceKind;
  /** Unterzeile in der Liste (Pfad, Hinweis) */
  info?: string;
  folder: FolderItem;
  /** Aus der Liste nehmen (verknüpft, Favorit, temporär) */
  forget?(): Promise<void>;
  /** Verknüpfter Ordner nach Neustart: Browser muss den Zugriff erst wieder erlauben */
  locked?(): Promise<boolean>;
  /** Zugriff erbitten (nur aus einem Antippen heraus) */
  unlock?(): Promise<boolean>;
}

/** Ordner zuerst, dann Dateien, jeweils natürlich sortiert ("Kick 2" vor "Kick 10") */
export function sortItems(items: Item[]): Item[] {
  return items.sort((a, b) => (a.kind !== b.kind ? (a.kind === 'dir' ? -1 : 1) : a.name.localeCompare(b.name, 'de', { numeric: true, sensitivity: 'base' })));
}

// ---------- File System Access (Bibliothek in OPFS und verknüpfte Ordner) ----------

type PermState = 'granted' | 'denied' | 'prompt';
interface PermHandle {
  queryPermission?(d: { mode: 'read' | 'readwrite' }): Promise<PermState>;
  requestPermission?(d: { mode: 'read' | 'readwrite' }): Promise<PermState>;
}

function handleFolder(dir: FileSystemDirectoryHandle, key: string, writable: boolean, parent?: FileSystemDirectoryHandle): FolderItem {
  const folder: FolderItem = {
    kind: 'dir',
    name: dir.name,
    key,
    async list() {
      const out: Item[] = [];
      for await (const h of dir.values()) {
        if (h.name.startsWith('.')) continue;
        const k = `${key}/${h.name}`;
        if (h.kind === 'directory') out.push(handleFolder(h as FileSystemDirectoryHandle, k, writable, dir));
        else if (isAudioName(h.name)) {
          const fh = h as FileSystemFileHandle;
          out.push({
            kind: 'file',
            name: h.name,
            key: k,
            read: () => fh.getFile(),
            remove: writable ? () => dir.removeEntry(h.name) : undefined,
          });
        }
      }
      // Größen erst nachträglich: getFile() je Datei kostet bei großen Ordnern sonst spürbar
      return sortItems(out);
    },
  };
  if (writable) {
    if (parent) folder.remove = () => parent.removeEntry(dir.name, { recursive: true });
    folder.add = (files, progress) => copyInto(dir, files, progress);
  }
  return folder;
}

/** Dateien (mit relativem Pfad) in einen OPFS-Ordner kopieren; Unterordner werden angelegt */
async function copyInto(dir: FileSystemDirectoryHandle, files: { file: File; path: string }[], progress?: (done: number, total: number) => void): Promise<number> {
  const audio = files.filter((f) => isAudioFile(f.file));
  let done = 0;
  for (const { file, path } of audio) {
    const parts = path.split('/').filter((p) => p && p !== '.' && p !== '..');
    const name = parts.pop() || file.name;
    let d = dir;
    for (const p of parts) d = await d.getDirectoryHandle(p, { create: true });
    const fh = await d.getFileHandle(name, { create: true });
    const w = await fh.createWritable();
    await w.write(file);
    await w.close();
    progress?.(++done, audio.length);
  }
  return done;
}

/** Kann der Browser in OPFS schreiben (Chrome 86+, Firefox 111+; Safari nur im Worker)? */
export function libraryWritable(): boolean {
  return typeof navigator !== 'undefined' && !!navigator.storage?.getDirectory && typeof FileSystemFileHandle !== 'undefined' && 'createWritable' in FileSystemFileHandle.prototype;
}

export async function libraryPlace(): Promise<Place | null> {
  if (!libraryWritable()) return null;
  try {
    const root = await navigator.storage.getDirectory();
    const lib = await root.getDirectoryHandle('samples', { create: true });
    const folder = handleFolder(lib, 'lib', true);
    return { id: 'lib', name: 'Bibliothek', kind: 'library', info: 'Samples in der App', folder: { ...folder, name: 'Bibliothek' } };
  } catch {
    return null;
  }
}

/** Kann der Browser echte Ordner öffnen und den Zugriff behalten? */
export function canLinkFolders(): boolean {
  return typeof window !== 'undefined' && 'showDirectoryPicker' in window;
}

// Verknüpfte Ordner: Handles lassen sich in IndexedDB ablegen (eigene kleine Datenbank)
const LINK_DB = 'fastdaw-files';

function linkDb(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const r = indexedDB.open(LINK_DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore('links', { keyPath: 'id' });
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

interface LinkRec {
  id: string;
  name: string;
  handle: FileSystemDirectoryHandle;
}

async function linkTx<T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await linkDb();
  return new Promise((res, rej) => {
    const r = f(db.transaction('links', mode).objectStore('links'));
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }).finally(() => db.close()) as Promise<T>;
}

function linkedPlace(rec: LinkRec): Place {
  const h = rec.handle as FileSystemDirectoryHandle & PermHandle;
  return {
    id: rec.id,
    name: rec.name,
    kind: 'linked',
    info: 'Ordner auf dem Gerät',
    folder: handleFolder(rec.handle, rec.id, false),
    forget: () => linkTx('readwrite', (s) => s.delete(rec.id)).then(() => {}),
    locked: async () => (h.queryPermission ? (await h.queryPermission({ mode: 'read' })) !== 'granted' : false),
    unlock: async () => (h.requestPermission ? (await h.requestPermission({ mode: 'read' })) === 'granted' : true),
  };
}

export async function linkedPlaces(): Promise<Place[]> {
  if (!canLinkFolders()) return [];
  try {
    const recs = await linkTx<LinkRec[]>('readonly', (s) => s.getAll() as IDBRequest<LinkRec[]>);
    return recs.map(linkedPlace);
  } catch {
    return [];
  }
}

/** Ordner wählen lassen und merken (null = abgebrochen) */
export async function linkFolder(): Promise<Place | null> {
  const pick = (window as unknown as { showDirectoryPicker(o?: object): Promise<FileSystemDirectoryHandle> }).showDirectoryPicker;
  let handle: FileSystemDirectoryHandle;
  try {
    handle = await pick.call(window, { id: 'fastdaw-samples', mode: 'read' });
  } catch (e) {
    if ((e as Error).name === 'AbortError') return null;
    throw e;
  }
  const recs = await linkTx<LinkRec[]>('readonly', (s) => s.getAll() as IDBRequest<LinkRec[]>);
  for (const r of recs) if (await r.handle.isSameEntry(handle)) return linkedPlace(r);
  const rec: LinkRec = { id: `link:${Date.now().toString(36)}`, name: handle.name, handle };
  await linkTx('readwrite', (s) => s.put(rec));
  return linkedPlace(rec);
}

// ---------- Ordner nur im Speicher (Fallback ohne OPFS) ----------

interface MemDir {
  dirs: Map<string, MemDir>;
  files: File[];
}

/** Baut aus einer flachen Dateiliste (webkitRelativePath) einen Ordnerbaum. */
export function memoryTree(files: { file: File; path: string }[]): MemDir {
  const root: MemDir = { dirs: new Map(), files: [] };
  for (const { file, path } of files) {
    if (!isAudioFile(file)) continue;
    const parts = path.split('/').filter(Boolean);
    parts.pop();
    let d = root;
    for (const p of parts) {
      if (!d.dirs.has(p)) d.dirs.set(p, { dirs: new Map(), files: [] });
      d = d.dirs.get(p)!;
    }
    d.files.push(file);
  }
  return root;
}

function memFolder(name: string, d: MemDir, key: string): FolderItem {
  return {
    kind: 'dir',
    name,
    key,
    list: async () =>
      sortItems([
        ...[...d.dirs].map(([n, sub]) => memFolder(n, sub, `${key}/${n}`)),
        ...d.files.map((f): FileItem => ({ kind: 'file', name: f.name, key: `${key}/${f.name}`, size: f.size, read: async () => f })),
      ]),
  };
}

let memCount = 0;
export function memoryPlace(name: string, files: { file: File; path: string }[], onForget: (p: Place) => void): Place {
  let tree = memoryTree(files);
  // Ein einzelner Oberordner (webkitdirectory liefert "Ordner/…"): direkt dessen Inhalt zeigen
  if (!tree.files.length && tree.dirs.size === 1) [[name, tree]] = [...tree.dirs];
  const id = `mem:${++memCount}`;
  const place: Place = {
    id,
    name,
    kind: 'memory',
    info: 'nur bis zum Schließen',
    folder: memFolder(name, tree, id),
    forget: async () => onForget(place),
  };
  return place;
}

// ---------- Desktop-App: echtes Dateisystem ----------

export interface NativeFs {
  places(): Promise<{ name: string; path: string }[]>;
  list(path: string): Promise<{ name: string; dir: boolean; size: number }[]>;
  read(path: string): Promise<ArrayBuffer>;
}

export function joinPath(dir: string, name: string): string {
  const sep = dir.includes('\\') && !dir.includes('/') ? '\\' : '/';
  return dir.endsWith(sep) ? dir + name : dir + sep + name;
}

export function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

export function nativeFolder(fs: NativeFs, path: string, name = baseName(path)): FolderItem {
  return {
    kind: 'dir',
    name,
    key: `fs:${path}`,
    list: async () =>
      sortItems(
        (await fs.list(path)).map((e): Item => {
          const p = joinPath(path, e.name);
          return e.dir
            ? nativeFolder(fs, p, e.name)
            : { kind: 'file', name: e.name, key: `fs:${p}`, size: e.size, read: async () => new File([await fs.read(p)], e.name) };
        }),
      ),
  };
}

const FAV_KEY = 'fastdaw.browser.favs';

export function loadFavorites(): { name: string; path: string }[] {
  try {
    const v = JSON.parse(localStorage.getItem(FAV_KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x?.path === 'string' && typeof x?.name === 'string') : [];
  } catch {
    return [];
  }
}

export function saveFavorites(f: { name: string; path: string }[]): void {
  localStorage.setItem(FAV_KEY, JSON.stringify(f));
}

export async function nativePlaces(fs: NativeFs): Promise<Place[]> {
  const favs = loadFavorites().map(
    (f): Place => ({
      id: `fav:${f.path}`,
      name: f.name,
      kind: 'favorite',
      info: f.path,
      folder: nativeFolder(fs, f.path, f.name),
      forget: async () => saveFavorites(loadFavorites().filter((x) => x.path !== f.path)),
    }),
  );
  let sys: { name: string; path: string }[] = [];
  try {
    sys = await fs.places();
  } catch {
    // ohne Startorte bleiben die Favoriten
  }
  // "Musik" gibt es je nach Sprache als Music oder Musik: doppelte Namen mit Pfad unterscheiden
  return [...favs, ...sys.map((p): Place => ({ id: `fs:${p.path}`, name: p.name, kind: 'native', info: p.path, folder: nativeFolder(fs, p.path, p.name) }))];
}

/** Größe lesbar: 820 KB, 4,2 MB */
export function formatSize(bytes: number | undefined): string {
  if (bytes === undefined) return '';
  if (bytes < 1e6) return `${Math.max(1, Math.round(bytes / 1e3))} KB`;
  return `${(bytes / 1e6).toFixed(bytes < 1e7 ? 1 : 0).replace('.', ',')} MB`;
}

export function formatDuration(s: number): string {
  if (s < 10) return `${s.toFixed(2).replace('.', ',')} s`;
  if (s < 60) return `${s.toFixed(1).replace('.', ',')} s`;
  return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
}
