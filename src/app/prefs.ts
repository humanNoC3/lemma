// Small per-device settings in localStorage. Nothing secret lives here.

export interface Account {
  id: string; // Google Drive permissionId (opaque)
  email: string;
  name: string;
}

export type Theme = 'system' | 'light' | 'dark';
export type Mode = 'write' | 'split' | 'read';

export interface Prefs {
  theme: Theme;
  paper: 'grid' | 'plain';
  autoLockMin: number;
  mode: Mode;
}

const ACCOUNT_KEY = 'lemma.account';
const PREFS_KEY = 'lemma.prefs';
const DEFAULTS: Prefs = { theme: 'system', paper: 'grid', autoLockMin: 10, mode: 'split' };
export const AUTO_LOCK_CHOICES = [1, 5, 10, 15, 30, 60];

function read(key: string): unknown {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as unknown) : null;
  } catch {
    return null;
  }
}

function write(key: string, value: unknown) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage blocked: settings just won't persist */
  }
}

export function loadAccount(): Account | null {
  const a = read(ACCOUNT_KEY) as Partial<Account> | null;
  if (!a || typeof a.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(a.id)) return null;
  return { id: a.id, email: String(a.email ?? '').slice(0, 320), name: String(a.name ?? '').slice(0, 200) };
}

export function saveAccount(a: Account | null) {
  write(ACCOUNT_KEY, a);
}

export function loadPrefs(): Prefs {
  const p = (read(PREFS_KEY) ?? {}) as Partial<Prefs>;
  return {
    theme: p.theme === 'light' || p.theme === 'dark' ? p.theme : 'system',
    paper: p.paper === 'plain' ? 'plain' : 'grid',
    autoLockMin: AUTO_LOCK_CHOICES.includes(Number(p.autoLockMin)) ? Number(p.autoLockMin) : DEFAULTS.autoLockMin,
    mode: p.mode === 'write' || p.mode === 'read' ? p.mode : 'split',
  };
}

export function savePrefs(p: Prefs) {
  write(PREFS_KEY, p);
  applyPrefs(p);
}

export function applyPrefs(p: Prefs = loadPrefs()) {
  const root = document.documentElement;
  if (p.theme === 'system') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', p.theme);
  root.setAttribute('data-paper', p.paper);
}
