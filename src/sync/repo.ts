// Local note operations: everything is encrypted before it touches IndexedDB.

import { decryptNote, encryptNote, newNoteId } from '../crypto/vault';
import type { LocalCache, LocalRecord } from '../store/cache';
import type { Note } from '../types';
import { CONFLICT_SUFFIX, sameContent } from './sync';

export interface SaveResult {
  rev: string;
  /** Set when a synced change landed underneath an edit; the other version was kept as this new note. */
  conflictCopy?: Note;
  conflictCopyRev?: string;
}

export class NoteRepo {
  constructor(
    private readonly cache: LocalCache,
    private readonly dek: CryptoKey,
  ) {}

  async loadAll(): Promise<{ notes: Note[]; revs: Map<string, string>; problems: string[] }> {
    const notes: Note[] = [];
    const revs = new Map<string, string>();
    const problems: string[] = [];
    for (const rec of await this.cache.all()) {
      if (rec.purge) continue;
      try {
        notes.push(await decryptNote(this.dek, rec.env));
        revs.set(rec.id, rec.env.rev);
      } catch (e) {
        problems.push((e as Error).message);
      }
    }
    return { notes, revs, problems };
  }

  async load(id: string): Promise<{ note: Note; rev: string } | null> {
    const rec = await this.cache.get(id);
    if (!rec || rec.purge) return null;
    return { note: await decryptNote(this.dek, rec.env), rev: rec.env.rev };
  }

  /**
   * Encrypt and store. `baseRev` is the rev the edited content started from (null for a new note);
   * if the stored record moved on meanwhile (sync brought another device's edit), that version is
   * kept as a conflict copy instead of being overwritten.
   */
  async save(note: Note, baseRev?: string | null): Promise<SaveResult> {
    const env = await encryptNote(this.dek, note);
    let displaced: LocalRecord | null = null;
    await this.cache.update(note.id, (cur) => {
      if (baseRev !== undefined && cur && cur.env.rev !== baseRev && !cur.purge) displaced = cur;
      return {
        id: note.id,
        env,
        dirty: true,
        syncedRev: cur?.syncedRev ?? null,
        driveId: cur?.driveId ?? null,
        remoteModifiedTime: cur?.remoteModifiedTime ?? null,
      };
    });
    if (displaced) {
      const theirs = await decryptNote(this.dek, (displaced as LocalRecord).env);
      if (!sameContent(theirs, note)) {
        const copy: Note = { ...theirs, id: newNoteId(), title: (theirs.title || 'Untitled').slice(0, 480) + CONFLICT_SUFFIX };
        const sub = await this.save(copy);
        return { rev: env.rev, conflictCopy: copy, conflictCopyRev: sub.rev };
      }
    }
    return { rev: env.rev };
  }

  /** Delete forever. Never-synced notes vanish now; others are removed from Drive on next sync. */
  async purge(id: string): Promise<void> {
    await this.cache.update(id, (cur) => {
      if (!cur) return undefined;
      if (!cur.driveId) return null;
      return { ...cur, purge: true, dirty: true };
    });
  }

  async pendingCount(): Promise<number> {
    return (await this.cache.all()).filter((r) => r.dirty).length;
  }
}
