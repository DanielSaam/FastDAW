// Dauerhafter Speicher: Ohne "persisted" darf Android die IndexedDB bei Platzmangel
// still löschen. Chrome entscheidet ohne Dialog (z.B. installierte PWA, häufige Nutzung).

export interface StorageStatus {
  supported: boolean;
  persisted: boolean;
  usage: number | null;
  quota: number | null;
}

export async function requestPersistence(): Promise<boolean> {
  if (!navigator.storage?.persist) return false;
  try {
    if (await navigator.storage.persisted()) return true;
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}

export async function storageStatus(): Promise<StorageStatus> {
  const s = navigator.storage;
  if (!s?.persisted) return { supported: false, persisted: false, usage: null, quota: null };
  const persisted = await s.persisted().catch(() => false);
  const est = await s.estimate?.().catch(() => undefined);
  return { supported: true, persisted, usage: est?.usage ?? null, quota: est?.quota ?? null };
}

export function formatBytes(n: number): string {
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(1)} GB`;
}
