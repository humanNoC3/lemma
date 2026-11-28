// Two-way sync between this device's encrypted cache and Google Drive.
// Rules (no silent data loss):
//   - Only one side changed → take that side.
//   - Both changed → keep both: this device's version stays, the other becomes "… (conflict copy)".
//   - One side moved the note to Trash while the other edited it → the edited version wins (restored).
//   - Removed from Drive by another device and unchanged here → removed here.
//   - Uploads re-check Drive's modifiedTime right before writing, so a fresh remote edit is never overwritten.
//   - Every local write is compare-and-swap on the record's rev, so typing during a sync is never lost.

import { decryptNote, encryptNote, newNoteId, parseEnvelope, parseVault } from '../crypto/vault';
import { AuthError, noteFileName, noteIdFromFileName, VAULT_FILE, type DriveApi, type DriveFile } from '../google/drive';
import type { LocalCache, LocalRecord } from '../store/cache';
import type { Note, NoteEnvelope, VaultFile } from '../types';

export class VaultMissingError extends Error {
  constructor() {
    super('Your vault is no longer in Google Drive. It may have been erased from another device.');
    this.name = 'VaultMissingError';
  }
}

export class VaultReplacedError extends Error {
  constructor(readonly remote: VaultFile) {
    super('The vault in Google Drive was replaced from another device. Unlock again to continue.');
    this.name = 'VaultReplacedError';
  }
}

export interface SyncContext {
  drive: DriveApi;
  cache: LocalCache;
  dek: CryptoKey;
  dekId: string;
}

export interface SyncReport {
  uploaded: number;
  downloaded: number;
  removedLocally: number;
  removedRemotely: number;
  conflicts: number;
  /** Ids whose local content changed because of this sync (UI should reload them). */
  changed: string[];
  /** Notes that could not be processed this time; retried next sync. */
  problems: string[];
  vaultUpdated: boolean;
}

export const sameContent = (a: Note, b: Note): boolean =>
  a.title === b.title &&
  a.body === b.body &&
  a.pinned === b.pinned &&
  (a.deletedAt === null) === (b.deletedAt === null) &&
  a.tags.length === b.tags.length &&
  a.tags.every((t, i) => t === b.tags[i]);

export const CONFLICT_SUFFIX = ' (conflict copy)';

export async function fetchRemoteVault(drive: DriveApi, files?: DriveFile[]): Promise<{ file: DriveFile; vault: VaultFile } | null> {
  const all = files ?? (await drive.list());
  // If two devices raced to create a vault, everyone agrees on the oldest one.
  const vaults = all.filter((f) => f.name === VAULT_FILE).sort((a, b) => a.createdTime.localeCompare(b.createdTime) || a.id.localeCompare(b.id));
  const first = vaults[0];
  if (!first) return null;
  return { file: first, vault: parseVault(await drive.download(first.id)) };
}

/** Upload a new vault. Returns the vault that won (ours, or an older one another device created first). */
export async function createRemoteVault(drive: DriveApi, vault: VaultFile): Promise<{ file: DriveFile; vault: VaultFile; ours: boolean }> {
  const existing = await fetchRemoteVault(drive);
  if (existing) return { ...existing, ours: existing.vault.dekId === vault.dekId };
  const file = await drive.create(VAULT_FILE, vault);
  const winner = await fetchRemoteVault(drive);
  if (winner && winner.vault.dekId !== vault.dekId) {
    await drive.remove(file.id);
    return { ...winner, ours: false };
  }
  return { file, vault, ours: true };
}

export async function syncOnce(ctx: SyncContext): Promise<SyncReport> {
  const { drive, cache, dek, dekId } = ctx;
  const report: SyncReport = {
    uploaded: 0, downloaded: 0, removedLocally: 0, removedRemotely: 0, conflicts: 0, changed: [], problems: [], vaultUpdated: false,
  };

  const files = await drive.list();

  // ---- vault ----
  const cached = await cache.getVault();
  const vaultFiles = files.filter((f) => f.name === VAULT_FILE).sort((a, b) => a.createdTime.localeCompare(b.createdTime) || a.id.localeCompare(b.id));
  const vf = vaultFiles[0];
  if (!vf) throw new VaultMissingError();
  if (!cached || cached.driveId !== vf.id || cached.modifiedTime !== vf.modifiedTime) {
    const remoteVault = parseVault(await drive.download(vf.id));
    if (remoteVault.dekId !== dekId) throw new VaultReplacedError(remoteVault);
    await cache.putVault({ vault: remoteVault, driveId: vf.id, modifiedTime: vf.modifiedTime });
    report.vaultUpdated = Boolean(cached);
  }

  // ---- index remote notes (newest first if duplicates) ----
  const remote = new Map<string, DriveFile[]>();
  for (const f of files) {
    const id = noteIdFromFileName(f.name);
    if (!id) continue;
    const list = remote.get(id) ?? [];
    list.push(f);
    remote.set(id, list);
  }
  for (const list of remote.values()) list.sort((a, b) => b.modifiedTime.localeCompare(a.modifiedTime));

  const downloadEnv = async (f: DriveFile, id: string): Promise<NoteEnvelope> => {
    const env = parseEnvelope(await drive.download(f.id));
    if (env.id !== id) throw new Error(`File ${f.name} holds a different note.`);
    await decryptNote(dek, env); // proves it is ours and intact before we keep it
    return env;
  };

  /** Replace local with remote unless the user edited meanwhile. */
  const takeRemote = async (base: LocalRecord, env: NoteEnvelope, f: DriveFile) => {
    const r = await cache.update(base.id, (cur) =>
      cur && cur.env.rev === base.env.rev
        ? { id: base.id, env, dirty: false, syncedRev: env.rev, driveId: f.id, remoteModifiedTime: f.modifiedTime }
        : undefined,
    );
    if (r && r.env.rev === env.rev) {
      report.downloaded++;
      report.changed.push(base.id);
    }
  };

  /** Mark uploaded, unless the user edited meanwhile (then stay dirty for the next round). */
  const commitUpload = async (id: string, uploaded: NoteEnvelope, f: DriveFile) => {
    const r = await cache.update(id, (cur) =>
      cur ? { ...cur, driveId: f.id, remoteModifiedTime: f.modifiedTime, syncedRev: uploaded.rev, dirty: cur.env.rev !== uploaded.rev } : undefined,
    );
    if (!r) await drive.remove(f.id); // purged locally while uploading
    report.uploaded++;
  };

  const upload = async (rec: LocalRecord, expected: DriveFile | null) => {
    if (expected) {
      const now = await drive.getMeta(expected.id);
      if (now && now.modifiedTime !== expected.modifiedTime) return; // changed under us → resolve next round
      if (now) return commitUpload(rec.id, rec.env, await drive.update(expected.id, rec.env));
    }
    return commitUpload(rec.id, rec.env, await drive.create(noteFileName(rec.id), rec.env));
  };

  const locals = await cache.all();
  const seen = new Set<string>();

  for (const L of locals) {
    seen.add(L.id);
    const R = remote.get(L.id)?.[0] ?? null;
    try {
      if (L.purge) {
        if (!R) {
          await cache.delete(L.id);
          report.removedLocally++;
        } else if (R.id === L.driveId && R.modifiedTime === L.remoteModifiedTime) {
          for (const f of remote.get(L.id)!) await drive.remove(f.id);
          await cache.delete(L.id);
          report.removedRemotely++;
        } else {
          // Edited elsewhere after we last saw it: keep that edit instead of destroying it.
          await takeRemote(L, await downloadEnv(R, L.id), R);
        }
        continue;
      }

      if (!R) {
        if (L.driveId && !L.dirty) {
          const r = await cache.update(L.id, (cur) => (cur && cur.env.rev === L.env.rev && !cur.dirty ? null : undefined));
          if (r === null) {
            report.removedLocally++;
            report.changed.push(L.id);
          }
        } else {
          await upload(L, null);
        }
        continue;
      }

      const remoteUnchanged = R.id === L.driveId && R.modifiedTime === L.remoteModifiedTime;
      if (remoteUnchanged) {
        if (L.dirty) await upload(L, R);
        continue;
      }

      const env = await downloadEnv(R, L.id);
      if (env.rev === L.env.rev || env.rev === L.syncedRev) {
        // Same content as ours or as our base: only bookkeeping changed.
        const r = await cache.update(L.id, (cur) =>
          cur ? { ...cur, driveId: R.id, remoteModifiedTime: R.modifiedTime, syncedRev: env.rev, dirty: cur.env.rev !== env.rev } : undefined,
        );
        if (r?.dirty) await upload(r, R);
        continue;
      }
      if (!L.dirty) {
        await takeRemote(L, env, R);
        continue;
      }

      // Both sides changed.
      const mine = await decryptNote(dek, L.env);
      const theirs = await decryptNote(dek, env);
      if (sameContent(mine, theirs)) {
        await takeRemote(L, env, R);
        continue;
      }
      const mineTrashed = mine.deletedAt !== null;
      const theirsTrashed = theirs.deletedAt !== null;
      if (theirsTrashed && !mineTrashed) {
        await upload({ ...L, driveId: R.id }, R); // my edit restores it
        continue;
      }
      if (mineTrashed && !theirsTrashed) {
        await takeRemote(L, env, R); // their edit restores it
        continue;
      }
      const copy: Note = { ...theirs, id: newNoteId(), title: (theirs.title || 'Untitled').slice(0, 480) + CONFLICT_SUFFIX };
      const copyEnv = await encryptNote(dek, copy);
      await cache.put({ id: copy.id, env: copyEnv, dirty: true, syncedRev: null, driveId: null, remoteModifiedTime: null });
      report.conflicts++;
      report.changed.push(copy.id);
      await upload({ ...L, driveId: R.id }, R);
      await upload((await cache.get(copy.id))!, null);
    } catch (e) {
      if (e instanceof AuthError) throw e;
      report.problems.push(`${L.id}: ${(e as Error).message}`);
    }
  }

  // ---- notes that exist only in Drive ----
  for (const [id, list] of remote) {
    if (seen.has(id)) continue;
    const R = list[0]!;
    try {
      const env = await downloadEnv(R, id);
      const r = await cache.update(id, (cur) =>
        cur ? undefined : { id, env, dirty: false, syncedRev: env.rev, driveId: R.id, remoteModifiedTime: R.modifiedTime },
      );
      if (r && r.env.rev === env.rev) {
        report.downloaded++;
        report.changed.push(id);
      }
    } catch (e) {
      if (e instanceof AuthError) throw e;
      report.problems.push(`${id}: ${(e as Error).message}`);
    }
  }

  return report;
}
