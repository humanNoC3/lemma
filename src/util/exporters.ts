import { parseEnvelope, parseVault } from '../crypto/vault';
import { LIMITS, type Note, type NoteEnvelope, type VaultFile } from '../types';

// ---------- Markdown export / import ----------

export function noteToMarkdown(n: Note): string {
  const fm = [
    '---',
    `title: ${JSON.stringify(n.title)}`,
    `tags: ${JSON.stringify(n.tags)}`,
    `created: ${new Date(n.createdAt).toISOString()}`,
    `updated: ${new Date(n.updatedAt).toISOString()}`,
    ...(n.pinned ? ['pinned: true'] : []),
    '---',
    '',
  ];
  return fm.join('\n') + n.body + (n.body.endsWith('\n') ? '' : '\n');
}

export function safeFileName(title: string, used: Set<string>, ext = '.md'): string {
  let base = title
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+/, '')
    .slice(0, 80)
    .replace(/[.\s]+$/, '');
  if (!base || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(base)) base = 'Untitled';
  let name = base + ext;
  for (let i = 2; used.has(name.toLowerCase()); i++) name = `${base} (${i})${ext}`;
  used.add(name.toLowerCase());
  return name;
}

export function cleanTag(raw: string): string {
  return raw
    .normalize('NFC')
    .trim()
    .replace(/^#+/, '')
    .replace(/\s+/g, '-')
    .replace(/[\u0000-\u001f\u007f,]/g, '')
    .slice(0, LIMITS.tagChars);
}

export function cleanTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const t of raw) {
    if (typeof t !== 'string') continue;
    const c = cleanTag(t);
    if (c && !out.includes(c)) out.push(c);
    if (out.length >= LIMITS.tags) break;
  }
  return out;
}

/** Reads a .md file (with optional front matter written by Lemma or similar apps). */
export function parseMarkdownFile(fileName: string, text: string): { title: string; body: string; tags: string[]; pinned: boolean } {
  let body = text.replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '');
  let title = fileName.replace(/\.(md|markdown|txt)$/i, '');
  let tags: string[] = [];
  let pinned = false;
  const fm = /^---\n([\s\S]*?)\n---\n?/.exec(body);
  if (fm) {
    for (const line of fm[1]!.split('\n')) {
      const m = /^(\w+):\s*(.*)$/.exec(line);
      if (!m) continue;
      const [, key, value] = m as unknown as [string, string, string];
      const json = (() => {
        try {
          return JSON.parse(value) as unknown;
        } catch {
          return value;
        }
      })();
      if (key === 'title' && typeof json === 'string') title = json;
      if (key === 'tags') tags = cleanTags(Array.isArray(json) ? json : String(json).replace(/^\[|\]$/g, '').split(','));
      if (key === 'pinned') pinned = json === true;
    }
    body = body.slice(fm[0].length);
  }
  return {
    title: title.slice(0, LIMITS.titleChars),
    body: body.slice(0, LIMITS.bodyChars),
    tags,
    pinned,
  };
}

// ---------- encrypted backup ----------

export interface Backup {
  format: 'lemma-backup';
  v: 1;
  exportedAt: number;
  vault: VaultFile;
  notes: NoteEnvelope[];
}

export function makeBackup(vault: VaultFile, notes: NoteEnvelope[]): string {
  const b: Backup = { format: 'lemma-backup', v: 1, exportedAt: Date.now(), vault, notes };
  return JSON.stringify(b);
}

export function parseBackup(text: string): Backup {
  let x: unknown;
  try {
    x = JSON.parse(text);
  } catch {
    throw new Error('This file is not a Lemma backup.');
  }
  const o = x as Record<string, unknown>;
  if (!o || o.format !== 'lemma-backup' || o.v !== 1 || !Array.isArray(o.notes)) throw new Error('This file is not a Lemma backup.');
  if (o.notes.length > 20_000) throw new Error('This backup has too many notes.');
  return {
    format: 'lemma-backup',
    v: 1,
    exportedAt: typeof o.exportedAt === 'number' ? o.exportedAt : 0,
    vault: parseVault(o.vault),
    notes: o.notes.map((n) => parseEnvelope(n)),
  };
}
