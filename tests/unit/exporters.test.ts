import 'fake-indexeddb/auto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createVault, encryptNote, newNoteId } from '../../src/crypto/vault';
import { LocalCache } from '../../src/store/cache';
import { NoteRepo } from '../../src/sync/repo';
import type { Note } from '../../src/types';
import { cleanTag, makeBackup, noteToMarkdown, parseBackup, parseMarkdownFile, safeFileName } from '../../src/util/exporters';
import { crc32, zip } from '../../src/util/zip';

const note = (over: Partial<Note> = {}): Note => ({
  id: newNoteId(),
  title: 'Groups: "rings" & fields',
  body: '# Hi\n\n$a^2$',
  tags: ['algebra', 'to-read'],
  pinned: true,
  createdAt: Date.UTC(2026, 0, 2),
  updatedAt: Date.UTC(2026, 0, 3),
  deletedAt: null,
  ...over,
});

describe('markdown export/import', () => {
  it('round-trips title, tags, pinned and body', () => {
    const n = note();
    const back = parseMarkdownFile('whatever.md', noteToMarkdown(n));
    expect(back).toEqual({ title: n.title, body: n.body + '\n', tags: n.tags, pinned: true });
  });

  it('uses the file name when there is no front matter, and handles CRLF and BOM', () => {
    expect(parseMarkdownFile('Lecture 3.md', '\uFEFFline1\r\nline2')).toEqual({ title: 'Lecture 3', body: 'line1\nline2', tags: [], pinned: false });
  });

  it('makes safe, unique file names', () => {
    const used = new Set<string>();
    expect(safeFileName('a/b:c*?', used)).toBe('a b c.md');
    expect(safeFileName('a b c', used)).toBe('a b c (2).md');
    expect(safeFileName('', used)).toBe('Untitled.md');
    expect(safeFileName('CON', used)).toBe('Untitled (2).md');
    expect(safeFileName('../../etc/passwd', used)).toBe('etc passwd.md');
  });

  it('cleans tags', () => {
    expect(cleanTag('  #Linear Algebra ')).toBe('Linear-Algebra');
    expect(cleanTag('a,b')).toBe('ab');
  });
});

describe('zip', () => {
  it('computes the standard CRC-32', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
  });

  it('writes an archive that unzip accepts, with UTF-8 names', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lemma-zip-'));
    const file = join(dir, 'x.zip');
    writeFileSync(file, zip([
      { name: 'Ω proof.md', data: new TextEncoder().encode('∎ done') },
      { name: 'b.md', data: new TextEncoder().encode('') },
    ]));
    const out = execFileSync('unzip', ['-t', file]).toString();
    expect(out).toMatch(/No errors detected/);
    expect(execFileSync('unzip', ['-p', file, 'Ω proof.md']).toString()).toBe('∎ done');
  });
});

describe('encrypted backup', () => {
  it('round-trips and validates', async () => {
    const { vault, dek } = await createVault('backup passphrase 123');
    const env = await encryptNote(dek, note());
    const text = makeBackup(vault, [env]);
    expect(text).not.toContain('algebra');
    const b = parseBackup(text);
    expect(b.vault.dekId).toBe(vault.dekId);
    expect(b.notes[0]).toEqual(env);
    expect(() => parseBackup('{"format":"nope"}')).toThrow(/not a Lemma backup/);
    expect(() => parseBackup('not json')).toThrow(/not a Lemma backup/);
  });
});

describe('repo save while sync changed the note underneath', () => {
  it('keeps the other version as a conflict copy instead of overwriting it', async () => {
    const { dek } = await createVault('repo passphrase 1234');
    const cache = await LocalCache.open('repoTest');
    const repo = new NoteRepo(cache, dek);
    const n = note({ title: 'Live', body: 'v1' });
    const { rev: base } = await repo.save(n, null);
    // Sync applies another device's edit to the cache:
    const remote = await encryptNote(dek, { ...n, body: 'from other device' });
    await cache.update(n.id, (cur) => ({ ...cur!, env: remote, dirty: false, syncedRev: remote.rev }));
    // The editor, still based on `base`, saves:
    const r = await repo.save({ ...n, body: 'typed here' }, base);
    expect(r.conflictCopy?.body).toBe('from other device');
    const all = (await repo.loadAll()).notes.map((x) => x.body).sort();
    expect(all).toEqual(['from other device', 'typed here']);
    // A normal follow-up save with the right base creates no copy.
    const r2 = await repo.save({ ...n, body: 'typed more' }, r.rev);
    expect(r2.conflictCopy).toBeUndefined();
  });
});
