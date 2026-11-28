// IndexedDB cache on this device. Holds ONLY ciphertext (note envelopes, vault.json) plus sync bookkeeping.

import type { NoteEnvelope, VaultFile } from '../types';

export interface LocalRecord {
  id: string;
  env: NoteEnvelope;
  /** Changes on this device not yet in Drive. */
  dirty: boolean;
  /** The rev Drive had last time we agreed with it. */
  syncedRev: string | null;
  driveId: string | null;
  remoteModifiedTime: string | null;
  /** "Delete forever" requested; remove from Drive on next sync. */
  purge?: boolean;
}

export interface CachedVault {
  vault: VaultFile;
  driveId: string | null;
  modifiedTime: string | null;
}

const VERSION = 1;

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
  });
}

export class LocalCache {
  private constructor(private readonly db: IDBDatabase) {}

  static dbName(accountId: string): string {
    return `lemma-v1-${accountId}`;
  }

  static async open(accountId: string): Promise<LocalCache> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(accountId)) throw new Error('Bad account id');
    const open = indexedDB.open(LocalCache.dbName(accountId), VERSION);
    open.onupgradeneeded = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains('notes')) db.createObjectStore('notes', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
    };
    const db = await req(open);
    db.onversionchange = () => db.close();
    return new LocalCache(db);
  }

  static async destroy(accountId: string): Promise<void> {
    await req(indexedDB.deleteDatabase(LocalCache.dbName(accountId)));
  }

  close(): void {
    this.db.close();
  }

  async getVault(): Promise<CachedVault | null> {
    const tx = this.db.transaction('meta', 'readonly');
    return ((await req(tx.objectStore('meta').get('vault'))) as CachedVault | undefined) ?? null;
  }

  async putVault(v: CachedVault): Promise<void> {
    const tx = this.db.transaction('meta', 'readwrite');
    tx.objectStore('meta').put(v, 'vault');
    await done(tx);
  }

  async getMeta<T>(key: string): Promise<T | undefined> {
    const tx = this.db.transaction('meta', 'readonly');
    return (await req(tx.objectStore('meta').get(key))) as T | undefined;
  }

  async setMeta(key: string, value: unknown): Promise<void> {
    const tx = this.db.transaction('meta', 'readwrite');
    tx.objectStore('meta').put(value, key);
    await done(tx);
  }

  async all(): Promise<LocalRecord[]> {
    const tx = this.db.transaction('notes', 'readonly');
    return (await req(tx.objectStore('notes').getAll())) as LocalRecord[];
  }

  async get(id: string): Promise<LocalRecord | null> {
    const tx = this.db.transaction('notes', 'readonly');
    return ((await req(tx.objectStore('notes').get(id))) as LocalRecord | undefined) ?? null;
  }

  async put(rec: LocalRecord): Promise<void> {
    const tx = this.db.transaction('notes', 'readwrite');
    tx.objectStore('notes').put(rec);
    await done(tx);
  }

  async delete(id: string): Promise<void> {
    const tx = this.db.transaction('notes', 'readwrite');
    tx.objectStore('notes').delete(id);
    await done(tx);
  }

  /**
   * Atomic read-modify-write. `fn` sees the current record and returns the new one
   * (or null to delete, or undefined to leave unchanged). Prevents sync from clobbering a fresh edit.
   */
  async update(id: string, fn: (cur: LocalRecord | null) => LocalRecord | null | undefined): Promise<LocalRecord | null> {
    const tx = this.db.transaction('notes', 'readwrite');
    const store = tx.objectStore('notes');
    const cur = ((await req(store.get(id))) as LocalRecord | undefined) ?? null;
    const next = fn(cur);
    if (next === null) store.delete(id);
    else if (next !== undefined) store.put(next);
    await done(tx);
    return next === undefined ? cur : next;
  }

  async clearNotes(): Promise<void> {
    const tx = this.db.transaction(['notes', 'meta'], 'readwrite');
    tx.objectStore('notes').clear();
    tx.objectStore('meta').clear();
    await done(tx);
  }
}
