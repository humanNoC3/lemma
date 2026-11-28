import { describe, expect, it } from 'vitest';
import {
  changePassphrase,
  checkPassphrase,
  CorruptDataError,
  createVault,
  decryptNote,
  encryptNote,
  newNoteId,
  parseVault,
  replaceRecoveryKey,
  unlockWithPassphrase,
  unlockWithRecoveryKey,
  WrongSecretError,
} from '../../src/crypto/vault';
import { decodeRecoveryKey, encodeRecoveryKey, RecoveryKeyFormatError } from '../../src/crypto/recovery';
import type { Note } from '../../src/types';
import { fromB64, toB64 } from '../../src/util/bytes';

const PASS = 'correct horse battery staple';

function sampleNote(over: Partial<Note> = {}): Note {
  return {
    id: newNoteId(),
    title: 'Euler',
    body: 'Secret: $e^{i\\pi}+1=0$ ∎',
    tags: ['math'],
    pinned: false,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    deletedAt: null,
    ...over,
  };
}

function flipByte(b64: string, index = 0): string {
  const b = fromB64(b64);
  b[index] = b[index]! ^ 0x01;
  return toB64(b);
}

describe('recovery key encoding', () => {
  it('round-trips and tolerates human formatting', () => {
    const bytes = crypto.getRandomValues(new Uint8Array(20));
    const key = encodeRecoveryKey(bytes);
    expect(key).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(decodeRecoveryKey(key)).toEqual(bytes);
    expect(decodeRecoveryKey(key.toLowerCase().replace(/-/g, ' '))).toEqual(bytes);
    expect(decodeRecoveryKey(key.replace(/1/g, 'l').replace(/0/g, 'O'))).toEqual(bytes);
  });

  it('rejects wrong length and invalid characters with clear messages', () => {
    expect(() => decodeRecoveryKey('ABCD')).toThrow(RecoveryKeyFormatError);
    expect(() => decodeRecoveryKey('U'.repeat(32))).toThrow(/not used/);
  });
});

describe('passphrase rules', () => {
  it('requires 12+ characters and no single repeated character', async () => {
    expect(checkPassphrase('short')).toMatch(/12/);
    expect(checkPassphrase('aaaaaaaaaaaaaaaa')).toMatch(/repeat/);
    expect(checkPassphrase(PASS)).toBeNull();
    await expect(createVault('too short')).rejects.toThrow(RangeError);
  });
});

describe('vault', () => {
  it('creates a vault that unlocks with the passphrase and with the recovery key', async () => {
    const { vault, dek, recoveryKey } = await createVault(PASS);
    expect(vault.kdf.iterations).toBeGreaterThanOrEqual(600_000);
    expect(dek.extractable).toBe(false);

    const note = sampleNote();
    const env = await encryptNote(dek, note);

    const k1 = await unlockWithPassphrase(vault, PASS);
    expect(await decryptNote(k1, env)).toEqual(note);
    const k2 = await unlockWithRecoveryKey(vault, recoveryKey);
    expect(await decryptNote(k2, env)).toEqual(note);
    expect(k1.extractable).toBe(false);
    expect(k2.extractable).toBe(false);
  });

  it('rejects a wrong passphrase and a wrong recovery key', async () => {
    const { vault } = await createVault(PASS);
    await expect(unlockWithPassphrase(vault, PASS + '!')).rejects.toThrow(WrongSecretError);
    const other = encodeRecoveryKey(new Uint8Array(20));
    await expect(unlockWithRecoveryKey(vault, other)).rejects.toThrow(WrongSecretError);
  });

  it('normalizes Unicode so the same passphrase typed on another device works', async () => {
    const composed = 'café crème brûlée'; // NFC
    const decomposed = composed.normalize('NFD');
    expect(decomposed).not.toEqual(composed);
    const { vault } = await createVault(composed);
    await expect(unlockWithPassphrase(vault, decomposed)).resolves.toBeDefined();
  });

  it('detects any tampering with the wrapped key', async () => {
    const { vault } = await createVault(PASS);
    await expect(unlockWithPassphrase({ ...vault, pass: { ...vault.pass, ct: flipByte(vault.pass.ct) } }, PASS)).rejects.toThrow(
      WrongSecretError,
    );
    await expect(unlockWithPassphrase({ ...vault, pass: { ...vault.pass, iv: flipByte(vault.pass.iv) } }, PASS)).rejects.toThrow(
      WrongSecretError,
    );
    // dekId is bound in the AAD: swapping it breaks unlock.
    await expect(unlockWithPassphrase({ ...vault, dekId: 'AAAAAAAAAAAAAAAA' }, PASS)).rejects.toThrow(WrongSecretError);
  });

  it('refuses downgraded or malformed vault files', () => {
    return createVault(PASS).then(({ vault }) => {
      expect(() => parseVault({ ...vault, kdf: { ...vault.kdf, iterations: 1000 } })).toThrow(CorruptDataError);
      expect(() => parseVault({ ...vault, kdf: { ...vault.kdf, hash: 'SHA-1' } })).toThrow(CorruptDataError);
      expect(() => parseVault({ ...vault, format: 'x' })).toThrow(CorruptDataError);
      expect(() => parseVault(null)).toThrow(CorruptDataError);
      expect(() => parseVault({ ...vault, pass: { iv: '!!', ct: vault.pass.ct } })).toThrow(CorruptDataError);
    });
  });

  it('changes the passphrase without re-encrypting notes; old passphrase stops working', async () => {
    const { vault, dek } = await createVault(PASS);
    const env = await encryptNote(dek, sampleNote());
    const extractable = await unlockWithPassphrase(vault, PASS, true);
    const next = await changePassphrase(vault, extractable, 'a brand new long passphrase');
    expect(next.kdf.salt).not.toEqual(vault.kdf.salt);
    await expect(unlockWithPassphrase(next, PASS)).rejects.toThrow(WrongSecretError);
    const k = await unlockWithPassphrase(next, 'a brand new long passphrase');
    await expect(decryptNote(k, env)).resolves.toBeDefined();
  });

  it('replaces the recovery key; the old one stops working', async () => {
    const { vault, recoveryKey } = await createVault(PASS);
    const extractable = await unlockWithRecoveryKey(vault, recoveryKey, true);
    const { vault: next, recoveryKey: fresh } = await replaceRecoveryKey(vault, extractable);
    expect(fresh).not.toEqual(recoveryKey);
    await expect(unlockWithRecoveryKey(next, recoveryKey)).rejects.toThrow(WrongSecretError);
    await expect(unlockWithRecoveryKey(next, fresh)).resolves.toBeDefined();
    await expect(unlockWithPassphrase(next, PASS)).resolves.toBeDefined();
  });
});

describe('note encryption', () => {
  it('produces fresh IV and rev each time and hides content', async () => {
    const { dek } = await createVault(PASS);
    const note = sampleNote({ title: 'TOP-SECRET-TITLE', body: 'TOP-SECRET-BODY', tags: ['TOP-SECRET-TAG'] });
    const a = await encryptNote(dek, note);
    const b = await encryptNote(dek, note);
    expect(a.iv).not.toEqual(b.iv);
    expect(a.rev).not.toEqual(b.rev);
    const serialized = JSON.stringify(a);
    expect(serialized).not.toMatch(/TOP-SECRET/);
    expect(atob(a.ct)).not.toMatch(/TOP-SECRET/);
  });

  it('pads ciphertext to 512-byte buckets', async () => {
    const { dek } = await createVault(PASS);
    const small = await encryptNote(dek, sampleNote({ body: 'a' }));
    const bigger = await encryptNote(dek, sampleNote({ body: 'a'.repeat(200) }));
    expect(fromB64(small.ct).length).toBe(512 + 16);
    expect(fromB64(bigger.ct).length).toBe(512 + 16);
  });

  it('rejects modified ciphertext, IV, rev or id', async () => {
    const { dek } = await createVault(PASS);
    const env = await encryptNote(dek, sampleNote());
    await expect(decryptNote(dek, { ...env, ct: flipByte(env.ct, 5) })).rejects.toThrow(CorruptDataError);
    await expect(decryptNote(dek, { ...env, iv: flipByte(env.iv) })).rejects.toThrow(CorruptDataError);
    await expect(decryptNote(dek, { ...env, rev: 'AAAAAAAAAAAAAAAA' })).rejects.toThrow(CorruptDataError);
    await expect(decryptNote(dek, { ...env, id: newNoteId() })).rejects.toThrow(CorruptDataError);
    await expect(decryptNote(dek, { ...env, format: 'evil' })).rejects.toThrow(CorruptDataError);
  });

  it('cannot be read with a different vault key', async () => {
    const a = await createVault(PASS);
    const b = await createVault(PASS);
    const env = await encryptNote(a.dek, sampleNote());
    await expect(decryptNote(b.dek, env)).rejects.toThrow(CorruptDataError);
  });

  it('refuses to encrypt invalid notes', async () => {
    const { dek } = await createVault(PASS);
    await expect(encryptNote(dek, sampleNote({ title: 'x'.repeat(501) }))).rejects.toThrow(CorruptDataError);
    await expect(encryptNote(dek, sampleNote({ tags: [''] }))).rejects.toThrow(CorruptDataError);
    await expect(encryptNote(dek, sampleNote({ id: 'bad id!' }))).rejects.toThrow(CorruptDataError);
  });
});
