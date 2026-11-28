/** A decrypted note. Exists only in memory while the vault is unlocked. */
export interface Note {
  id: string;
  title: string;
  body: string;
  tags: string[];
  pinned: boolean;
  createdAt: number;
  updatedAt: number;
  /** Set when moved to Trash. Notes in Trash are deleted for good after 30 days. */
  deletedAt: number | null;
}

/** What is stored in Google Drive and on this device for each note. Only ciphertext. */
export interface NoteEnvelope {
  format: 'lemma-note';
  v: 1;
  id: string;
  /** Random revision id, new on every save. Bound into the ciphertext (AAD). */
  rev: string;
  iv: string;
  ct: string;
}

export interface WrappedKey {
  iv: string;
  ct: string;
}

/** vault.json — holds the note key, locked twice: by the passphrase and by the recovery key. */
export interface VaultFile {
  format: 'lemma-vault';
  v: 1;
  dekId: string;
  createdAt: number;
  updatedAt: number;
  kdf: { name: 'PBKDF2'; hash: 'SHA-256'; iterations: number; salt: string };
  pass: WrappedKey;
  recovery: { salt: string; wrap: WrappedKey };
}

export const LIMITS = {
  titleChars: 500,
  bodyChars: 2_000_000,
  tags: 50,
  tagChars: 64,
} as const;
