import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { createVault, newNoteId } from '../../src/crypto/vault';
import { VAULT_FILE } from '../../src/google/drive';
import { LocalCache } from '../../src/store/cache';
import { NoteRepo } from '../../src/sync/repo';
import { CONFLICT_SUFFIX, createRemoteVault, syncOnce, VaultMissingError, VaultReplacedError } from '../../src/sync/sync';
import type { Note, VaultFile } from '../../src/types';
import { FakeDrive } from './fakeDrive';

let drive: FakeDrive;
let dek: CryptoKey;
let vault: VaultFile;
let deviceSeq = 0;

interface Device {
  cache: LocalCache;
  repo: NoteRepo;
  sync: () => ReturnType<typeof syncOnce>;
  notes: () => Promise<Note[]>;
}

async function device(): Promise<Device> {
  const cache = await LocalCache.open(`dev${++deviceSeq}`);
  const repo = new NoteRepo(cache, dek);
  return {
    cache,
    repo,
    sync: () => syncOnce({ drive, cache, dek, dekId: vault.dekId }),
    notes: async () => (await repo.loadAll()).notes.sort((a, b) => a.title.localeCompare(b.title)),
  };
}

function note(over: Partial<Note> = {}): Note {
  const now = Date.now();
  return { id: newNoteId(), title: 'T', body: '', tags: [], pinned: false, createdAt: now, updatedAt: now, deletedAt: null, ...over };
}

beforeEach(async () => {
  drive = new FakeDrive();
  const v = await createVault('test passphrase long enough');
  dek = v.dek;
  vault = v.vault;
  await createRemoteVault(drive, vault);
});

describe('sync', () => {
  it('moves a note from device A to device B, encrypted in transit', async () => {
    const A = await device();
    const B = await device();
    await A.repo.save(note({ title: 'Plan', body: 'SECRET-PLAN' }));
    const ra = await A.sync();
    expect(ra.uploaded).toBe(1);
    expect(drive.contents()).not.toContain('SECRET-PLAN');
    expect(drive.contents()).not.toContain('Plan');
    const rb = await B.sync();
    expect(rb.downloaded).toBe(1);
    expect((await B.notes())[0]!.body).toBe('SECRET-PLAN');
    // Second sync is a no-op.
    expect((await A.sync()).uploaded).toBe(0);
    expect((await B.sync()).downloaded).toBe(0);
  });

  it('propagates edits both ways', async () => {
    const A = await device();
    const B = await device();
    const n = note({ title: 'X', body: 'v1' });
    await A.repo.save(n);
    await A.sync();
    await B.sync();
    await B.repo.save({ ...n, body: 'v2' });
    await B.sync();
    const r = await A.sync();
    expect(r.changed).toContain(n.id);
    expect((await A.notes())[0]!.body).toBe('v2');
  });

  it('keeps both versions when two devices edit the same note', async () => {
    const A = await device();
    const B = await device();
    const n = note({ title: 'Draft', body: 'base' });
    await A.repo.save(n);
    await A.sync();
    await B.sync();
    await A.repo.save({ ...n, body: 'from A' });
    await B.repo.save({ ...n, body: 'from B' });
    await A.sync();
    const rb = await B.sync();
    expect(rb.conflicts).toBe(1);
    await A.sync();
    const a = await A.notes();
    const b = await B.notes();
    expect(a.map((x) => x.body).sort()).toEqual(['from A', 'from B']);
    expect(b.map((x) => x.body).sort()).toEqual(['from A', 'from B']);
    expect(a.find((x) => x.body === 'from A')!.title).toBe('Draft' + CONFLICT_SUFFIX);
    expect(b.find((x) => x.body === 'from B')!.title).toBe('Draft');
  });

  it('identical edits on two devices do not create a conflict', async () => {
    const A = await device();
    const B = await device();
    const n = note({ body: 'base' });
    await A.repo.save(n);
    await A.sync();
    await B.sync();
    await A.repo.save({ ...n, body: 'same' });
    await B.repo.save({ ...n, body: 'same' });
    await A.sync();
    expect((await B.sync()).conflicts).toBe(0);
    expect((await B.notes()).length).toBe(1);
  });

  it('an edit beats a move to Trash on another device', async () => {
    const A = await device();
    const B = await device();
    const n = note({ body: 'base' });
    await A.repo.save(n);
    await A.sync();
    await B.sync();
    await A.repo.save({ ...n, deletedAt: Date.now() });
    await B.repo.save({ ...n, body: 'important edit' });
    await A.sync();
    await B.sync();
    await A.sync();
    for (const d of [A, B]) {
      const all = await d.notes();
      expect(all.length).toBe(1);
      expect(all[0]!.body).toBe('important edit');
      expect(all[0]!.deletedAt).toBeNull();
    }
  });

  it('delete forever propagates, but never destroys an unsynced edit elsewhere', async () => {
    const A = await device();
    const B = await device();
    const n1 = note({ title: 'gone' });
    const n2 = note({ title: 'kept' });
    await A.repo.save(n1);
    await A.repo.save(n2);
    await A.sync();
    await B.sync();

    await A.repo.purge(n1.id);
    await A.repo.purge(n2.id);
    await B.repo.save({ ...n2, body: 'edited on B before hearing about the delete' });
    await A.sync();
    expect((await A.notes()).length).toBe(0);

    const rb = await B.sync();
    expect(rb.removedLocally).toBe(1);
    const b = await B.notes();
    expect(b.map((x) => x.title)).toEqual(['kept']);
    await A.sync();
    expect((await A.notes()).map((x) => x.body)).toEqual(['edited on B before hearing about the delete']);
  });

  it('purge does not delete a version edited remotely after we last synced', async () => {
    const A = await device();
    const B = await device();
    const n = note({ body: 'v1' });
    await A.repo.save(n);
    await A.sync();
    await B.sync();
    await B.repo.save({ ...n, body: 'v2 from B' });
    await B.sync();
    await A.repo.purge(n.id);
    await A.sync();
    expect((await A.notes()).map((x) => x.body)).toEqual(['v2 from B']);
  });

  it('typing during an upload is never lost', async () => {
    const A = await device();
    const n = note({ body: 'v1' });
    await A.repo.save(n);
    await A.sync();
    await A.repo.save({ ...n, body: 'v2' });
    drive.beforeUpdate = async () => {
      drive.beforeUpdate = undefined;
      await A.repo.save({ ...n, body: 'v3 typed while uploading' });
    };
    await A.sync();
    expect((await A.cache.get(n.id))!.dirty).toBe(true);
    expect((await A.notes())[0]!.body).toBe('v3 typed while uploading');
    await A.sync();
    expect((await A.cache.get(n.id))!.dirty).toBe(false);
    const B = await device();
    await B.sync();
    expect((await B.notes())[0]!.body).toBe('v3 typed while uploading');
  });

  it('does not overwrite a remote edit that lands between list and upload', async () => {
    const A = await device();
    const B = await device();
    const n = note({ body: 'v1' });
    await A.repo.save(n);
    await A.sync();
    await B.sync();
    await B.repo.save({ ...n, body: 'B wins the race' });
    await A.repo.save({ ...n, body: 'A local' });
    // B uploads right after A lists (simulated by syncing B inside A's getMeta check).
    const realGetMeta = drive.getMeta.bind(drive);
    let once = true;
    drive.getMeta = async (id) => {
      if (once) {
        once = false;
        await B.sync();
      }
      return realGetMeta(id);
    };
    await A.sync();
    drive.getMeta = realGetMeta;
    await A.sync();
    await B.sync();
    const bodies = (await A.notes()).map((x) => x.body).sort();
    expect(bodies).toEqual(['A local', 'B wins the race']);
  });

  it('skips unreadable files without stopping, and reports them', async () => {
    const A = await device();
    const good = note({ title: 'good' });
    await A.repo.save(good);
    await A.sync();
    const fake = await drive.create(`n_${newNoteId()}.json`, { format: 'lemma-note', v: 1, id: 'x', rev: 'y', iv: 'z', ct: 'w' });
    drive.failDownloadFor.add(fake.id);
    const B = await device();
    const r = await B.sync();
    expect(r.problems.length).toBe(1);
    expect((await B.notes()).map((x) => x.title)).toEqual(['good']);
  });

  it('stops when the vault was erased or replaced elsewhere', async () => {
    const A = await device();
    await A.sync();
    const vf = [...drive.files.values()].find((s) => s.file.name === VAULT_FILE)!;
    drive.files.delete(vf.file.id);
    await expect(A.sync()).rejects.toThrow(VaultMissingError);
    const other = await createVault('another passphrase here');
    await drive.create(VAULT_FILE, other.vault);
    await expect(A.sync()).rejects.toThrow(VaultReplacedError);
  });

  it('picks up a passphrase change from another device', async () => {
    const A = await device();
    await A.sync();
    const vf = [...drive.files.values()].find((s) => s.file.name === VAULT_FILE)!;
    drive.touch(vf.file.id, { ...vault, updatedAt: vault.updatedAt + 1 });
    const r = await A.sync();
    expect(r.vaultUpdated).toBe(true);
    expect((await A.cache.getVault())!.vault.updatedAt).toBe(vault.updatedAt + 1);
  });
});

describe('createRemoteVault', () => {
  it('first vault wins a race between two devices', async () => {
    const d = new FakeDrive();
    const v1 = await createVault('first device passphrase');
    const v2 = await createVault('second device passphrase');
    const r1 = await createRemoteVault(d, v1.vault);
    const r2 = await createRemoteVault(d, v2.vault);
    expect(r1.ours).toBe(true);
    expect(r2.ours).toBe(false);
    expect(r2.vault.dekId).toBe(v1.vault.dekId);
    expect([...d.files.values()].filter((s) => s.file.name === VAULT_FILE).length).toBe(1);
  });
});
