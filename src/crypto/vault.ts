// All encryption lives here. Uses only the browser's built-in WebCrypto — no crypto libraries.
//
// Key hierarchy
//   passphrase ──PBKDF2-SHA256 (600k)──▶ KEK₁ ─┐
//   recovery key (160 bit) ──HKDF-SHA256──▶ KEK₂ ─┼─ AES-256-GCM wrap ─▶ DEK (random 256-bit)
//                                                 │
//   DEK ──AES-256-GCM (random 96-bit IV, AAD = id+rev)──▶ each note
//
// The DEK used during a session is imported as non-extractable, so page code cannot read its bytes.

import { LIMITS, type Note, type NoteEnvelope, type VaultFile, type WrappedKey } from '../types';
import { buf, fromB64, fromUtf8, randomBytes, randomId, toB64, utf8 } from '../util/bytes';
import { decodeRecoveryKey, encodeRecoveryKey, RECOVERY_KEY_BYTES } from './recovery';

export const PBKDF2_ITERATIONS = 600_000;
/** Vault files asking for fewer iterations are rejected (downgrade protection). */
export const MIN_PBKDF2_ITERATIONS = 600_000;
export const MAX_PBKDF2_ITERATIONS = 10_000_000;
export const MIN_PASSPHRASE_LENGTH = 12;
const PAD_BLOCK = 512;

const subtle = (): SubtleCrypto => {
  if (!globalThis.crypto?.subtle) throw new Error('This browser has no WebCrypto. Use a current browser over HTTPS.');
  return globalThis.crypto.subtle;
};

export class WrongSecretError extends Error {
  constructor(message = 'That passphrase is not correct.') {
    super(message);
    this.name = 'WrongSecretError';
  }
}

export class CorruptDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CorruptDataError';
  }
}

// ---------- key derivation ----------

function normalizePassphrase(p: string): Uint8Array<ArrayBuffer> {
  return buf(utf8(p.normalize('NFC')));
}

async function passphraseKek(passphrase: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const base = await subtle().importKey('raw', normalizePassphrase(passphrase), 'PBKDF2', false, ['deriveKey']);
  return subtle().deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: buf(salt), iterations },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['wrapKey', 'unwrapKey'],
  );
}

async function recoveryKek(recovery: Uint8Array, salt: Uint8Array): Promise<CryptoKey> {
  const base = await subtle().importKey('raw', buf(recovery), 'HKDF', false, ['deriveKey']);
  return subtle().deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: buf(salt), info: buf(utf8('lemma/recovery/v1')) },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['wrapKey', 'unwrapKey'],
  );
}

const aadPass = (dekId: string) => buf(utf8(`lemma/vault/v1/${dekId}/pass`));
const aadRecovery = (dekId: string) => buf(utf8(`lemma/vault/v1/${dekId}/recovery`));
const aadNote = (id: string, rev: string) => buf(utf8(`lemma/note/v1/${id}/${rev}`));

async function wrap(dek: CryptoKey, kek: CryptoKey, aad: Uint8Array<ArrayBuffer>): Promise<WrappedKey> {
  const iv = randomBytes(12);
  const ct = await subtle().wrapKey('raw', dek, kek, { name: 'AES-GCM', iv: buf(iv), additionalData: aad });
  return { iv: toB64(iv), ct: toB64(new Uint8Array(ct)) };
}

async function unwrap(
  w: WrappedKey,
  kek: CryptoKey,
  aad: Uint8Array<ArrayBuffer>,
  extractable: boolean,
  wrongMessage: string,
): Promise<CryptoKey> {
  try {
    return await subtle().unwrapKey(
      'raw',
      buf(fromB64(w.ct)),
      kek,
      { name: 'AES-GCM', iv: buf(fromB64(w.iv)), additionalData: aad },
      { name: 'AES-GCM', length: 256 },
      extractable,
      ['encrypt', 'decrypt'],
    );
  } catch {
    // AES-GCM authentication failed: wrong secret, or the file was changed.
    throw new WrongSecretError(wrongMessage);
  }
}

/** Re-import a key as non-extractable for day-to-day use. */
async function toSessionKey(extractableDek: CryptoKey): Promise<CryptoKey> {
  const raw = new Uint8Array(await subtle().exportKey('raw', extractableDek));
  try {
    return await subtle().importKey('raw', raw, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  } finally {
    raw.fill(0);
  }
}

// ---------- vault lifecycle ----------

export function checkPassphrase(p: string): string | null {
  if ([...p.normalize('NFC')].length < MIN_PASSPHRASE_LENGTH) {
    return `Use at least ${MIN_PASSPHRASE_LENGTH} characters. A few random words work well.`;
  }
  if (/^(.)\1+$/.test(p)) return 'Do not repeat one character.';
  return null;
}

export interface NewVault {
  vault: VaultFile;
  dek: CryptoKey;
  recoveryKey: string;
}

export async function createVault(passphrase: string, iterations = PBKDF2_ITERATIONS): Promise<NewVault> {
  const problem = checkPassphrase(passphrase);
  if (problem) throw new RangeError(problem);
  const dekId = randomId(12);
  const extractable = await subtle().generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  const salt = randomBytes(16);
  const recoverySalt = randomBytes(16);
  const recoveryBytes = randomBytes(RECOVERY_KEY_BYTES);
  try {
    const now = Date.now();
    const vault: VaultFile = {
      format: 'lemma-vault',
      v: 1,
      dekId,
      createdAt: now,
      updatedAt: now,
      kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations, salt: toB64(salt) },
      pass: await wrap(extractable, await passphraseKek(passphrase, salt, iterations), aadPass(dekId)),
      recovery: {
        salt: toB64(recoverySalt),
        wrap: await wrap(extractable, await recoveryKek(recoveryBytes, recoverySalt), aadRecovery(dekId)),
      },
    };
    return { vault, dek: await toSessionKey(extractable), recoveryKey: encodeRecoveryKey(recoveryBytes) };
  } finally {
    recoveryBytes.fill(0);
  }
}

export async function unlockWithPassphrase(vault: VaultFile, passphrase: string, extractable = false): Promise<CryptoKey> {
  const v = parseVault(vault);
  const kek = await passphraseKek(passphrase, fromB64(v.kdf.salt), v.kdf.iterations);
  return unwrap(v.pass, kek, aadPass(v.dekId), extractable, 'That passphrase is not correct.');
}

export async function unlockWithRecoveryKey(vault: VaultFile, recoveryKey: string, extractable = false): Promise<CryptoKey> {
  const v = parseVault(vault);
  const bytes = decodeRecoveryKey(recoveryKey);
  try {
    const kek = await recoveryKek(bytes, fromB64(v.recovery.salt));
    return await unwrap(v.recovery.wrap, kek, aadRecovery(v.dekId), extractable, 'That recovery key does not match this vault.');
  } finally {
    bytes.fill(0);
  }
}

/** New passphrase. Needs the DEK unlocked as extractable (by old passphrase or recovery key). */
export async function changePassphrase(
  vault: VaultFile,
  extractableDek: CryptoKey,
  newPassphrase: string,
  iterations = PBKDF2_ITERATIONS,
): Promise<VaultFile> {
  const problem = checkPassphrase(newPassphrase);
  if (problem) throw new RangeError(problem);
  const v = parseVault(vault);
  const salt = randomBytes(16);
  return {
    ...v,
    updatedAt: Date.now(),
    kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations, salt: toB64(salt) },
    pass: await wrap(extractableDek, await passphraseKek(newPassphrase, salt, iterations), aadPass(v.dekId)),
  };
}

/** New recovery key; the old one stops working. */
export async function replaceRecoveryKey(
  vault: VaultFile,
  extractableDek: CryptoKey,
): Promise<{ vault: VaultFile; recoveryKey: string }> {
  const v = parseVault(vault);
  const salt = randomBytes(16);
  const bytes = randomBytes(RECOVERY_KEY_BYTES);
  try {
    return {
      vault: {
        ...v,
        updatedAt: Date.now(),
        recovery: { salt: toB64(salt), wrap: await wrap(extractableDek, await recoveryKek(bytes, salt), aadRecovery(v.dekId)) },
      },
      recoveryKey: encodeRecoveryKey(bytes),
    };
  } finally {
    bytes.fill(0);
  }
}

export { toSessionKey };

// ---------- notes ----------

function pad(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  // Pad with spaces (valid trailing JSON whitespace) so file sizes reveal only a 512-byte bucket.
  const size = Math.ceil((bytes.length + 1) / PAD_BLOCK) * PAD_BLOCK;
  const out = new Uint8Array(new ArrayBuffer(size));
  out.fill(0x20);
  out.set(bytes);
  return out;
}

export async function encryptNote(dek: CryptoKey, note: Note): Promise<NoteEnvelope> {
  const clean = parseNote(note, note.id);
  const rev = randomId(12);
  const iv = randomBytes(12);
  const ct = await subtle().encrypt(
    { name: 'AES-GCM', iv: buf(iv), additionalData: aadNote(clean.id, rev) },
    dek,
    pad(utf8(JSON.stringify(clean))),
  );
  return { format: 'lemma-note', v: 1, id: clean.id, rev, iv: toB64(iv), ct: toB64(new Uint8Array(ct)) };
}

export async function decryptNote(dek: CryptoKey, envelope: unknown): Promise<Note> {
  const env = parseEnvelope(envelope);
  let plain: ArrayBuffer;
  try {
    plain = await subtle().decrypt(
      { name: 'AES-GCM', iv: buf(fromB64(env.iv)), additionalData: aadNote(env.id, env.rev) },
      dek,
      buf(fromB64(env.ct)),
    );
  } catch {
    throw new CorruptDataError(`Note ${env.id} could not be decrypted. It was changed outside Lemma or uses another key.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fromUtf8(new Uint8Array(plain)));
  } catch {
    throw new CorruptDataError(`Note ${env.id} is not valid.`);
  }
  return parseNote(parsed, env.id);
}

// ---------- strict validation of anything read from Drive or disk ----------

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isStr = (x: unknown, max = 10_000): x is string => typeof x === 'string' && x.length <= max;
const isB64 = (x: unknown, max = 4_000_000): x is string => isStr(x, max) && x.length > 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(x);
const isId = (x: unknown): x is string => isStr(x, 64) && /^[A-Za-z0-9_-]{8,64}$/.test(x);
const isTime = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0 && x < 1e14;

function isWrapped(x: unknown): x is WrappedKey {
  return isObj(x) && isB64(x.iv, 64) && isB64(x.ct, 256);
}

export function parseVault(x: unknown): VaultFile {
  const bad = (why: string) => new CorruptDataError(`vault.json is not valid (${why}).`);
  if (!isObj(x) || x.format !== 'lemma-vault' || x.v !== 1) throw bad('format');
  if (!isId(x.dekId)) throw bad('dekId');
  if (!isTime(x.createdAt) || !isTime(x.updatedAt)) throw bad('dates');
  const k = x.kdf;
  if (!isObj(k) || k.name !== 'PBKDF2' || k.hash !== 'SHA-256' || !isB64(k.salt, 64)) throw bad('kdf');
  if (typeof k.iterations !== 'number' || !Number.isInteger(k.iterations)) throw bad('iterations');
  if (k.iterations < MIN_PBKDF2_ITERATIONS || k.iterations > MAX_PBKDF2_ITERATIONS) throw bad('iterations out of range');
  if (!isWrapped(x.pass)) throw bad('pass');
  const r = x.recovery;
  if (!isObj(r) || !isB64(r.salt, 64) || !isWrapped(r.wrap)) throw bad('recovery');
  return {
    format: 'lemma-vault',
    v: 1,
    dekId: x.dekId,
    createdAt: x.createdAt,
    updatedAt: x.updatedAt,
    kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: k.iterations, salt: k.salt as string },
    pass: { iv: x.pass.iv, ct: x.pass.ct },
    recovery: { salt: r.salt as string, wrap: { iv: (r.wrap as WrappedKey).iv, ct: (r.wrap as WrappedKey).ct } },
  };
}

export function parseEnvelope(x: unknown): NoteEnvelope {
  if (!isObj(x) || x.format !== 'lemma-note' || x.v !== 1 || !isId(x.id) || !isId(x.rev) || !isB64(x.iv, 64) || !isB64(x.ct, 12_000_000)) {
    throw new CorruptDataError('A note file is not valid.');
  }
  return { format: 'lemma-note', v: 1, id: x.id, rev: x.rev, iv: x.iv, ct: x.ct };
}

export function parseNote(x: unknown, expectedId: string): Note {
  const bad = (why: string) => new CorruptDataError(`Note ${expectedId} is not valid (${why}).`);
  if (!isObj(x)) throw bad('shape');
  if (x.id !== expectedId || !isId(x.id)) throw bad('id mismatch');
  if (!isStr(x.title, LIMITS.titleChars)) throw bad('title');
  if (!isStr(x.body, LIMITS.bodyChars)) throw bad('body');
  if (!Array.isArray(x.tags) || x.tags.length > LIMITS.tags || !x.tags.every((t) => isStr(t, LIMITS.tagChars) && t.length > 0)) {
    throw bad('tags');
  }
  if (typeof x.pinned !== 'boolean') throw bad('pinned');
  if (!isTime(x.createdAt) || !isTime(x.updatedAt)) throw bad('dates');
  if (x.deletedAt !== null && !isTime(x.deletedAt)) throw bad('deletedAt');
  return {
    id: x.id,
    title: x.title,
    body: x.body,
    tags: [...(x.tags as string[])],
    pinned: x.pinned,
    createdAt: x.createdAt,
    updatedAt: x.updatedAt,
    deletedAt: x.deletedAt as number | null,
  };
}

/** New note id: 128 random bits, URL-safe. */
export function newNoteId(): string {
  return randomId(16);
}
