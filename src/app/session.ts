// An unlocked session: decrypted notes in memory, autosave queue, background sync, auto-lock.
// lock() saves everything, then drops the key and every decrypted note.

import { newNoteId } from '../crypto/vault';
import type { GoogleAuth } from '../google/auth';
import { AuthError, GoogleDrive, type DriveApi } from '../google/drive';
import type { LocalCache } from '../store/cache';
import { NoteRepo } from '../sync/repo';
import { syncOnce, VaultMissingError, VaultReplacedError } from '../sync/sync';
import type { Note, VaultFile } from '../types';
import type { Account } from './prefs';

export type SyncState = 'saving' | 'syncing' | 'synced' | 'local' | 'needs-connect' | 'offline' | 'error';

export interface SyncStatus {
  state: SyncState;
  pending: number;
  lastSyncAt: number | null;
  message?: string;
}

export interface SessionEvents {
  /** Note ids whose content changed from outside the editor (sync, import, conflict copy). null = everything. */
  notes: (ids: string[] | null) => void;
  status: (s: SyncStatus) => void;
  /** The vault was erased or replaced elsewhere; the app must lock and re-route. */
  vaultGone: (kind: 'missing' | 'replaced') => void;
  /** Connected to a different Google account than this vault belongs to. */
  wrongAccount: (email: string) => void;
}

const SAVE_DELAY = 400;
const SYNC_AFTER_SAVE = 1500;
const SYNC_INTERVAL = 60_000;
const TRASH_DAYS = 30;

export class Session {
  readonly notes = new Map<string, Note>();
  private readonly revs = new Map<string, string>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly chains = new Map<string, Promise<void>>();
  private repo: NoteRepo;
  readonly drive: DriveApi;
  private syncTimer: ReturnType<typeof setTimeout> | null = null;
  private syncRunning: Promise<void> | null = null;
  private syncAgain = false;
  private interval: ReturnType<typeof setInterval>;
  private failures = 0;
  private lastActivity = Date.now();
  private locked = false;
  private listeners: { [K in keyof SessionEvents]: Set<SessionEvents[K]> } = {
    notes: new Set(),
    status: new Set(),
    vaultGone: new Set(),
    wrongAccount: new Set(),
  };
  status: SyncStatus = { state: 'local', pending: 0, lastSyncAt: null };
  private offAuth: () => void;
  private readonly onOnline = () => this.requestSync(0);

  constructor(
    readonly account: Account,
    readonly cache: LocalCache,
    private dek: CryptoKey | null,
    public vault: VaultFile,
    readonly auth: GoogleAuth,
    private autoLockMin: number,
    private readonly onAutoLock: () => void,
    drive?: DriveApi,
  ) {
    this.repo = new NoteRepo(cache, dek!);
    this.drive = drive ?? new GoogleDrive(() => auth.get(), () => auth.invalidate());
    this.interval = setInterval(() => this.tick(), 10_000);
    this.offAuth = auth.onChange(() => {
      if (auth.connected()) this.requestSync(0);
      else this.refreshStatus();
    });
    addEventListener('online', this.onOnline);
  }

  on<K extends keyof SessionEvents>(ev: K, fn: SessionEvents[K]): () => void {
    this.listeners[ev].add(fn);
    return () => this.listeners[ev].delete(fn);
  }

  private emit<K extends keyof SessionEvents>(ev: K, ...args: Parameters<SessionEvents[K]>) {
    for (const fn of this.listeners[ev]) (fn as (...a: unknown[]) => void)(...args);
  }

  get dekId(): string {
    return this.vault.dekId;
  }

  /** Raw access for re-encrypting imports; only valid while unlocked. */
  get key(): CryptoKey {
    if (!this.dek) throw new Error('Locked');
    return this.dek;
  }

  // ---------- lifecycle ----------

  async load(): Promise<string[]> {
    const { notes, revs, problems } = await this.repo.loadAll();
    for (const n of notes) {
      this.notes.set(n.id, n);
      this.revs.set(n.id, revs.get(n.id)!);
    }
    // Empty the Trash of anything older than 30 days.
    const cutoff = Date.now() - TRASH_DAYS * 86_400_000;
    for (const n of notes) if (n.deletedAt !== null && n.deletedAt < cutoff) await this.purge(n.id);
    await this.refreshStatus();
    this.requestSync(0);
    return problems;
  }

  touch() {
    this.lastActivity = Date.now();
  }

  setAutoLock(min: number) {
    this.autoLockMin = min;
  }

  private tick() {
    if (this.locked) return;
    if (Date.now() - this.lastActivity > this.autoLockMin * 60_000) {
      this.onAutoLock();
      return;
    }
    if (document.visibilityState === 'visible' && !this.syncTimer && !this.syncRunning) {
      if (Date.now() - (this.status.lastSyncAt ?? 0) > SYNC_INTERVAL) this.requestSync(0);
    }
  }

  /** Save everything, then forget the key and all decrypted notes. */
  async lock(): Promise<void> {
    if (this.locked) return;
    await this.flush();
    this.locked = true;
    clearInterval(this.interval);
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncTimer = null;
    this.offAuth();
    removeEventListener('online', this.onOnline);
    await this.syncRunning?.catch(() => {});
    this.notes.clear();
    this.revs.clear();
    this.dek = null;
    for (const set of Object.values(this.listeners)) set.clear();
  }

  isLocked() {
    return this.locked;
  }

  // ---------- editing ----------

  create(init: Partial<Note> = {}): Note {
    const now = Date.now();
    const n: Note = { id: newNoteId(), title: '', body: '', tags: [], pinned: false, createdAt: now, updatedAt: now, deletedAt: null, ...init };
    this.notes.set(n.id, n);
    this.scheduleSave(n.id, 0);
    return n;
  }

  update(id: string, patch: Partial<Omit<Note, 'id' | 'createdAt'>>, { delay = SAVE_DELAY, touch = true } = {}) {
    const cur = this.notes.get(id);
    if (!cur || this.locked) return;
    this.notes.set(id, { ...cur, ...patch, updatedAt: touch ? Date.now() : cur.updatedAt });
    this.scheduleSave(id, delay);
  }

  trash(id: string) {
    this.update(id, { deletedAt: Date.now(), pinned: false }, { delay: 0 });
  }

  restore(id: string) {
    this.update(id, { deletedAt: null }, { delay: 0 });
  }

  async purge(id: string) {
    const t = this.timers.get(id);
    if (t) clearTimeout(t);
    this.timers.delete(id);
    await this.chains.get(id);
    this.notes.delete(id);
    this.revs.delete(id);
    await this.repo.purge(id);
    this.requestSync(SYNC_AFTER_SAVE);
    await this.refreshStatus();
  }

  hasPendingEdits(id?: string): boolean {
    return id ? this.timers.has(id) : this.timers.size > 0;
  }

  private scheduleSave(id: string, delay: number) {
    const t = this.timers.get(id);
    if (t) clearTimeout(t);
    this.timers.set(id, setTimeout(() => void this.saveNow(id), delay));
    if (this.status.state !== 'saving') this.setStatus({ ...this.status, state: 'saving' });
  }

  private saveNow(id: string): Promise<void> {
    const t = this.timers.get(id);
    if (t) clearTimeout(t);
    this.timers.delete(id);
    const run = async () => {
      const note = this.notes.get(id);
      if (!note || this.locked) return;
      const base = this.revs.get(id) ?? null;
      const r = await this.repo.save(note, base);
      this.revs.set(id, r.rev);
      if (r.conflictCopy && r.conflictCopyRev) {
        this.notes.set(r.conflictCopy.id, r.conflictCopy);
        this.revs.set(r.conflictCopy.id, r.conflictCopyRev);
        this.emit('notes', [r.conflictCopy.id]);
      }
    };
    const chain = (this.chains.get(id) ?? Promise.resolve()).then(run).catch((e: unknown) => {
      this.setStatus({ ...this.status, state: 'error', message: `Could not save on this device: ${(e as Error).message}` });
    });
    this.chains.set(id, chain);
    void chain.then(async () => {
      if (this.chains.get(id) === chain) this.chains.delete(id);
      if (!this.timers.size && !this.locked) {
        await this.refreshStatus();
        this.requestSync(SYNC_AFTER_SAVE);
      }
    });
    return chain;
  }

  /** Write every pending edit to the encrypted local cache now. */
  async flush(): Promise<void> {
    for (const id of [...this.timers.keys()]) void this.saveNow(id);
    await Promise.all([...this.chains.values()]);
  }

  /** Add notes (import). Existing ids with different content get a fresh id. */
  addNotes(notes: Note[]): number {
    let added = 0;
    for (const n of notes) {
      const existing = this.notes.get(n.id);
      if (existing && existing.body === n.body && existing.title === n.title) continue;
      const note = existing ? { ...n, id: newNoteId(), title: `${n.title || 'Untitled'} (restored)`.slice(0, 500) } : n;
      this.notes.set(note.id, note);
      this.scheduleSave(note.id, 0);
      added++;
    }
    this.emit('notes', null);
    return added;
  }

  // ---------- sync ----------

  private setStatus(s: SyncStatus) {
    this.status = s;
    this.emit('status', s);
  }

  private async refreshStatus(message?: string) {
    if (this.locked) return;
    const pending = await this.repo.pendingCount();
    let state: SyncState;
    if (this.timers.size) state = 'saving';
    else if (this.syncRunning) state = 'syncing';
    else if (!navigator.onLine) state = 'offline';
    else if (!this.auth.connected()) state = 'needs-connect';
    else if (message) state = 'error';
    else state = pending ? 'local' : 'synced';
    this.setStatus({ state, pending, lastSyncAt: this.status.lastSyncAt, message });
  }

  requestSync(delay: number) {
    if (this.locked) return;
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      void this.runSync();
    }, delay);
  }

  private async runSync(): Promise<void> {
    if (this.locked) return;
    if (this.syncRunning) {
      this.syncAgain = true;
      return;
    }
    if (!this.auth.connected() || !navigator.onLine) {
      await this.refreshStatus();
      return;
    }
    this.syncRunning = (async () => {
      this.setStatus({ ...this.status, state: 'syncing' });
      let error: string | undefined;
      try {
        await this.flush();
        if (!this.verifiedAccount) {
          const user = await this.drive.about();
          if (user.permissionId !== this.account.id) {
            this.emit('wrongAccount', user.emailAddress);
            return;
          }
          this.verifiedAccount = true;
        }
        const report = await syncOnce({ drive: this.drive, cache: this.cache, dek: this.key, dekId: this.dekId });
        if (this.locked) return;
        if (report.vaultUpdated) {
          const cv = await this.cache.getVault();
          if (cv) this.vault = cv.vault;
        }
        await this.applyChanges(report.changed);
        this.failures = 0;
        this.status.lastSyncAt = Date.now();
        if (report.problems.length) error = `${report.problems.length} note(s) in Drive could not be read. They were skipped.`;
      } catch (e) {
        if (e instanceof VaultMissingError) return this.emit('vaultGone', 'missing');
        if (e instanceof VaultReplacedError) return this.emit('vaultGone', 'replaced');
        if (e instanceof AuthError) {
          this.auth.invalidate();
        } else {
          this.failures++;
          error = (e as Error).message;
          const backoff = Math.min(5 * 60_000, 15_000 * 2 ** (this.failures - 1));
          this.requestSync(backoff);
        }
      } finally {
        this.syncRunning = null;
      }
      await this.refreshStatus(error);
    })();
    await this.syncRunning;
    if (this.syncAgain) {
      this.syncAgain = false;
      this.requestSync(0);
    }
  }

  private verifiedAccount = false;

  /** Run a sync now and wait for it (used before signing out). */
  async syncNow(): Promise<void> {
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncTimer = null;
    await this.syncRunning;
    await this.runSync();
  }

  /** Pull synced changes into memory — but never over an edit that has not been saved yet. */
  private async applyChanges(ids: string[]) {
    const applied: string[] = [];
    for (const id of new Set(ids)) {
      if (this.timers.has(id)) continue; // the pending save will keep both versions
      await this.chains.get(id);
      const r = await this.repo.load(id);
      if (!r) {
        if (this.notes.delete(id)) applied.push(id);
        this.revs.delete(id);
      } else {
        this.notes.set(id, r.note);
        this.revs.set(id, r.rev);
        applied.push(id);
      }
    }
    if (applied.length) this.emit('notes', applied);
  }

  /** All encrypted envelopes + vault, for the encrypted backup. */
  async backupData() {
    await this.flush();
    const recs = (await this.cache.all()).filter((r) => !r.purge);
    return { vault: this.vault, envs: recs.map((r) => r.env) };
  }
}
