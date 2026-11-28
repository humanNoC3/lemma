// App entry: routes between sign-in, vault setup, unlock and the notebook.

import '@fontsource/atkinson-hyperlegible-next/400.css';
import '@fontsource/atkinson-hyperlegible-next/400-italic.css';
import '@fontsource/atkinson-hyperlegible-next/700.css';
import '@fontsource/atkinson-hyperlegible-next/800.css';
import '@fontsource/atkinson-hyperlegible-mono/400.css';
import 'katex/dist/katex.min.css';
import './styles/app.css';

import { applyPrefs, loadAccount, loadPrefs, saveAccount, type Account } from './app/prefs';
import { Session } from './app/session';
import { RecoveryKeyFormatError } from './crypto/recovery';
import {
  changePassphrase,
  checkPassphrase,
  CorruptDataError,
  createVault,
  decryptNote,
  newNoteId,
  replaceRecoveryKey,
  toSessionKey,
  unlockWithPassphrase,
  unlockWithRecoveryKey,
  WrongSecretError,
} from './crypto/vault';
import { AuthCancelledError, GoogleAuth, isValidClientId, type Token } from './google/auth';
import { AuthError, DriveError, GoogleDrive } from './google/drive';
import { LocalCache, type CachedVault } from './store/cache';
import { createRemoteVault, fetchRemoteVault } from './sync/sync';
import type { Note, VaultFile } from './types';
import { makeBackup, noteToMarkdown, parseBackup, parseMarkdownFile, safeFileName } from './util/exporters';
import { zip } from './util/zip';
import { download, h, pickFiles } from './ui/dom';
import {
  busyTabScreen,
  configMissingScreen,
  loadingScreen,
  messageScreen,
  recoverScreen,
  recoveryKeyPanel,
  recoveryKeyScreen,
  setupScreen,
  unlockScreen,
  vaultMissingScreen,
  welcomeScreen,
} from './ui/gate';
import { confirmDialog, modal, passphraseDialog, passphraseStrength, toast } from './ui/overlay';
import { openSettings, type SettingsActions } from './ui/settings';
import { Workspace } from './ui/workspace';

const root = document.getElementById('app')!;
/** Where the app lives: '/' normally, '/lemma/' on GitHub Pages. */
const BASE = import.meta.env.BASE_URL;
let auth: GoogleAuth;
let session: Session | null = null;
let workspace: Workspace | null = null;
const caches = new Map<string, LocalCache>();

const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const today = () => new Date().toISOString().slice(0, 10);

function show(el: HTMLElement) {
  root.replaceChildren(el);
  root.removeAttribute('aria-busy');
}

function describe(e: unknown): string {
  if (e instanceof AuthCancelledError || e instanceof AuthError || e instanceof WrongSecretError || e instanceof RecoveryKeyFormatError) return e.message;
  if (e instanceof DriveError) return e.status === 0 ? 'Cannot reach Google. Check your internet connection and try again.' : e.message;
  if (e instanceof CorruptDataError) return e.message;
  if (e instanceof TypeError) return 'Cannot reach Google. Check your internet connection and try again.';
  return (e as Error)?.message || 'Something went wrong. Try again.';
}

async function openCache(accountId: string): Promise<LocalCache> {
  let c = caches.get(accountId);
  if (!c) {
    c = await LocalCache.open(accountId);
    caches.set(accountId, c);
  }
  return c;
}

function drive() {
  return new GoogleDrive(() => auth.get(), () => auth.invalidate());
}

/** Starts Google sign-in. Must run synchronously inside a click/submit handler. */
function connect(opts: { loginHint?: string; selectAccount?: boolean; signal?: AbortSignal }): Promise<Token> {
  try {
    return auth.connect(opts);
  } catch (e) {
    return Promise.reject(e);
  }
}

// ---------- one tab at a time ----------

function acquireTabLock(steal = false): Promise<'ok' | 'busy'> {
  if (!('locks' in navigator)) return Promise.resolve('ok');
  return new Promise((resolve) => {
    navigator.locks
      .request('lemma-app', steal ? { steal: true } : { ifAvailable: true }, (lock) => {
        if (!lock) {
          resolve('busy');
          return;
        }
        resolve('ok');
        return new Promise<void>(() => {}); // held until this tab closes
      })
      .catch(async (e: unknown) => {
        if ((e as Error)?.name !== 'AbortError') return;
        await teardown();
        show(messageScreen('Lemma moved to another tab', 'You opened Lemma in another tab, so this one stepped aside.', { label: 'Use Lemma here', run: () => location.reload() }));
      });
  });
}

// ---------- routing ----------

async function route(message?: string): Promise<void> {
  const account = loadAccount();
  if (!account) {
    if (auth.connected()) return afterGoogle().catch((e) => show(welcome(null, describe(e))));
    return show(welcome(null));
  }
  const cache = await openCache(account.id);
  const cv = await cache.getVault();
  if (!cv) {
    if (auth.connected()) return afterGoogle().catch((e) => show(welcome(account, describe(e))));
    return show(welcome(account));
  }
  show(
    unlockScreen({
      account,
      message,
      onUnlock: (pass) => unlock(account, cache, pass),
      onForgot: () => showRecover(account, cache),
      onSwitch: () => {
        void connect({ selectAccount: true })
          .then(() => afterGoogle())
          .catch((e) => toast(describe(e), { error: true }));
      },
    }),
  );
}

function welcome(account: Account | null, error?: string): HTMLElement {
  const el = welcomeScreen({
    account,
    onContinue: (selectAccount, signal) =>
      connect(selectAccount ? { selectAccount: true, signal } : { loginHint: account?.email, signal })
        .then(() => afterGoogle())
        .then(
          () => null,
          (e) => describe(e),
        ),
  });
  if (error) queueMicrotask(() => toast(error, { error: true }));
  return el;
}

/**
 * After Google sign-in: identify the account and find (or create) its vault.
 * Never leaves a spinner behind: any failure becomes a screen that says what went wrong.
 */
async function afterGoogle(): Promise<void> {
  try {
    await openDriveFolder();
  } catch (e) {
    if (e instanceof AuthError || !auth.connected()) return show(welcome(loadAccount(), describe(e)));
    show(messageScreen('Could not open your Google Drive folder', describe(e), { label: 'Try again', run: () => void afterGoogle() }));
  }
}

async function openDriveFolder(): Promise<void> {
  show(loadingScreen('Opening your Google Drive folder…'));
  const d = drive();
  const user = await d.about();
  const account: Account = { id: user.permissionId, email: user.emailAddress, name: user.displayName };
  saveAccount(account);
  const cache = await openCache(account.id);
  const remote = await fetchRemoteVault(d);
  const cv = await cache.getVault();
  if (!remote) {
    if (cv) {
      const count = (await cache.all()).filter((r) => !r.purge).length;
      return show(
        vaultMissingScreen({
          localNotes: count,
          onRestore: (pass) => restoreFromDevice(account, cache, cv, pass),
          onStartFresh: () => void startFresh(account, cache),
        }),
      );
    }
    return show(setupScreen({ account, onCreate: (pass) => createNewVault(account, cache, pass) }));
  }
  let message: string | undefined;
  if (cv && cv.vault.dekId !== remote.vault.dekId) {
    await retireOldCache(cache, cv);
    message = 'This Google account has a different vault than the one on this device. Unlock it with its passphrase.';
  }
  await cache.putVault({ vault: remote.vault, driveId: remote.file.id, modifiedTime: remote.file.modifiedTime });
  return route(message);
}

/**
 * This device holds notes for a vault that is no longer the one in Drive. Before clearing it, save every
 * local note (still encrypted, opens with the old passphrase) as a file, so nothing is ever lost.
 */
async function retireOldCache(cache: LocalCache, cv: CachedVault) {
  const recs = (await cache.all()).filter((r) => !r.purge);
  if (recs.length) {
    download(`lemma-previous-vault-${today()}.json`, makeBackup(cv.vault, recs.map((r) => r.env)), 'application/json');
    toast(`Saved this device's ${recs.length} note(s) from the previous vault as an encrypted backup file. Import it any time with the old passphrase.`, { ms: 15_000 });
  }
  await cache.clearNotes();
}

function unlock(account: Account, cache: LocalCache, pass: string): Promise<string | null> {
  const connecting = auth.connected() || !navigator.onLine ? null : connect({ loginHint: account.email });
  connecting?.catch((e) => {
    if (session) toast(`${describe(e)} Your notes stay on this device until you connect.`, { error: true });
  });
  return (async () => {
    const cv = await cache.getVault();
    if (!cv) return 'This device has no vault. Reload the page.';
    let dek: CryptoKey;
    try {
      dek = await unlockWithPassphrase(cv.vault, pass);
    } catch (e) {
      return describe(e);
    }
    await startSession(account, cache, dek, cv.vault);
    return null;
  })().catch(describe);
}

async function createNewVault(account: Account, cache: LocalCache, pass: string): Promise<string | null> {
  const problem = checkPassphrase(pass);
  if (problem) return problem;
  try {
    const { vault, dek, recoveryKey } = await createVault(pass);
    const r = await createRemoteVault(drive(), vault);
    if (!r.ours) {
      await cache.putVault({ vault: r.vault, driveId: r.file.id, modifiedTime: r.file.modifiedTime });
      await route('A vault was just created from another device. Unlock it with the passphrase you chose there.');
      return null;
    }
    await cache.clearNotes();
    await cache.putVault({ vault, driveId: r.file.id, modifiedTime: r.file.modifiedTime });
    show(recoveryKeyScreen({ recoveryKey, onDone: () => void startSession(account, cache, dek, vault, true) }));
    return null;
  } catch (e) {
    return describe(e);
  }
}

async function restoreFromDevice(account: Account, cache: LocalCache, cv: CachedVault, pass: string): Promise<string | null> {
  try {
    const dek = await unlockWithPassphrase(cv.vault, pass);
    const r = await createRemoteVault(drive(), cv.vault);
    if (!r.ours) return 'Another vault was created in this Google account meanwhile. Reload the page.';
    for (const rec of await cache.all()) {
      if (rec.purge) await cache.delete(rec.id);
      else await cache.put({ ...rec, dirty: true, driveId: null, remoteModifiedTime: null, syncedRev: null });
    }
    await cache.putVault({ vault: cv.vault, driveId: r.file.id, modifiedTime: r.file.modifiedTime });
    await startSession(account, cache, dek, cv.vault);
    toast('Uploading this device’s copy to Google Drive.');
    return null;
  } catch (e) {
    return describe(e);
  }
}

async function startFresh(account: Account, cache: LocalCache) {
  const ok = await confirmDialog({
    title: 'Start a new vault?',
    body: 'The encrypted copy on this device will be deleted, and you will choose a new passphrase.',
    confirm: 'Delete and start over',
    danger: true,
  });
  if (!ok) return;
  await cache.clearNotes();
  show(setupScreen({ account, onCreate: (pass) => createNewVault(account, cache, pass) }));
}

function showRecover(account: Account, cache: LocalCache) {
  show(
    recoverScreen({
      onBack: () => void route(),
      onRecover: (key, pass) => {
        const connecting = auth.connected() ? Promise.resolve(null) : connect({ loginHint: account.email });
        return (async () => {
          const cv = await cache.getVault();
          if (!cv) return 'This device has no vault. Reload the page.';
          let extractable: CryptoKey;
          try {
            extractable = await unlockWithRecoveryKey(cv.vault, key, true);
          } catch (e) {
            return describe(e);
          }
          const problem = checkPassphrase(pass);
          if (problem) return problem;
          try {
            await connecting;
          } catch (e) {
            return `${describe(e)} Lemma needs Google to save your new passphrase.`;
          }
          const d = drive();
          const user = await d.about();
          if (user.permissionId !== account.id) return `You signed in as ${user.emailAddress}, but this vault belongs to ${account.email}.`;
          const remote = await fetchRemoteVault(d);
          if (!remote || remote.vault.dekId !== cv.vault.dekId) return 'The vault in Google Drive changed. Reload the page.';
          const next = await changePassphrase(remote.vault, extractable, pass);
          const file = await d.update(remote.file.id, next);
          await cache.putVault({ vault: next, driveId: file.id, modifiedTime: file.modifiedTime });
          await startSession(account, cache, await toSessionKey(extractable), next);
          toast('New passphrase set. Your recovery key still works.');
          return null;
        })().catch(describe);
      },
    }),
  );
}

// ---------- the open notebook ----------

const WELCOME = (mod: string, alt: string) => `Everything you write here is encrypted on this device before it is saved or synced. Only your passphrase or recovery key can open it.

## Try it
- [ ] Tick this box in the preview
- [ ] Press ${alt} N for a new note
- [ ] Press ${mod} K to search

## Math
Inline: $e^{i\\pi} + 1 = 0$

$$
\\int_{-\\infty}^{\\infty} e^{-x^2}\\,dx = \\sqrt{\\pi}
$$

## Tips
- Add tags under the title to group notes.
- Focus mode (${mod} .) hides everything except your words.
- Settings has an encrypted backup you can keep offline.
`;

async function startSession(account: Account, cache: LocalCache, dek: CryptoKey, vault: VaultFile, firstRun = false) {
  await teardown();
  show(loadingScreen('Decrypting your notes…'));
  const s = new Session(account, cache, dek, vault, auth, loadPrefs().autoLockMin, () => void lockApp('Locked after inactivity.'));
  session = s;
  s.on('vaultGone', (kind) => void onVaultGone(kind));
  s.on('wrongAccount', (email) => void onWrongAccount(email));
  const problems = await s.load();
  if (firstRun) s.create({ title: 'Welcome to Lemma', body: WELCOME(isMac ? '⌘' : 'Ctrl', isMac ? '⌥' : 'Alt'), tags: ['lemma'] });
  workspace = new Workspace(s, {
    lock: () => void lockApp(),
    connect: () => {
      connect({ loginHint: account.email }).catch((e) => toast(describe(e), { error: true }));
    },
    openSettings: () => void openSettings(s, settingsActions(s)),
  });
  show(workspace.root);
  if (problems.length) toast(`${problems.length} note(s) on this device could not be decrypted and were skipped.`, { error: true });
}

/** Save, then drop the key, the notes and the UI. */
async function teardown() {
  for (const d of document.querySelectorAll('dialog')) d.close();
  document.querySelectorAll('.menu').forEach((m) => m.remove());
  const s = session;
  session = null;
  if (s) await s.lock();
  workspace?.destroy();
  workspace = null;
}

async function lockApp(message?: string) {
  if (!session) return;
  await teardown();
  await route(message);
}

async function onVaultGone(kind: 'missing' | 'replaced') {
  await teardown();
  try {
    await afterGoogle();
    if (kind === 'replaced') toast('The vault was replaced from another device.', { ms: 8000 });
  } catch (e) {
    await route(describe(e));
  }
}

async function onWrongAccount(email: string) {
  const account = session?.account;
  await teardown();
  await auth.revoke();
  await route(`You connected ${email}, but this notebook belongs to ${account?.email ?? 'another account'}. Connect the right account to sync.`);
}

// ---------- settings actions ----------

function settingsActions(s: Session): SettingsActions {
  const needGoogle = (): boolean => {
    if (auth.connected()) return true;
    toast('Connect Google first (use the status at the bottom left). This change must be saved to Drive.', { error: true, ms: 6000 });
    return false;
  };

  const uploadVault = async (next: VaultFile) => {
    const cv = await s.cache.getVault();
    if (!cv?.driveId) throw new Error('The vault is not in Google Drive yet. Wait for sync and try again.');
    const file = await s.drive.update(cv.driveId, next);
    await s.cache.putVault({ vault: next, driveId: file.id, modifiedTime: file.modifiedTime });
    s.vault = next;
  };

  return {
    changePassphrase: async () => {
      if (!needGoogle()) return;
      await modal<void>('Change passphrase', (close) => {
        const field = (id: string, label: string, ac: string) => {
          const input = h('input', { class: 'input', id, type: 'password', autocomplete: ac, required: true });
          return { input, el: h('div', { class: 'field' }, h('label', { for: id }, label), input) };
        };
        const cur = field('cp-cur', 'Current passphrase', 'current-password');
        const n1 = field('cp-new', 'New passphrase', 'new-password');
        const n2 = field('cp-new2', 'Type the new one again', 'new-password');
        const tip = h('p', { class: 'hint' });
        n1.input.addEventListener('input', () => (tip.textContent = passphraseStrength(n1.input.value).tip));
        const err = h('p', { class: 'error', role: 'alert' });
        const btn = h('button', { type: 'submit', class: 'btn btn-primary' }, 'Change passphrase');
        queueMicrotask(() => cur.input.focus());
        return h(
          'form',
          {
            on: {
              submit: async (e) => {
                e.preventDefault();
                err.textContent = '';
                if (n1.input.value !== n2.input.value) return void (err.textContent = 'The two new passphrases are different.');
                const problem = checkPassphrase(n1.input.value);
                if (problem) return void (err.textContent = problem);
                btn.disabled = true;
                try {
                  const extractable = await unlockWithPassphrase(s.vault, cur.input.value, true);
                  await uploadVault(await changePassphrase(s.vault, extractable, n1.input.value));
                  close();
                  toast('Passphrase changed on all your devices.');
                } catch (e2) {
                  err.textContent = describe(e2);
                } finally {
                  btn.disabled = false;
                }
              },
            },
          },
          cur.el, n1.el, tip, n2.el, err,
          h('div', { class: 'dlg-actions' }, h('button', { type: 'button', class: 'btn', on: { click: () => close() } }, 'Cancel'), btn),
        );
      }, undefined);
    },

    newRecoveryKey: async () => {
      if (!needGoogle()) return;
      let extractable: CryptoKey | null = null;
      const ok = await passphraseDialog({
        title: 'Make a new recovery key',
        body: 'Your old recovery key will stop working. Enter your passphrase to continue.',
        confirm: 'Continue',
        check: async (p) => {
          try {
            extractable = await unlockWithPassphrase(s.vault, p, true);
            return null;
          } catch (e) {
            return describe(e);
          }
        },
      });
      if (!ok || !extractable) return;
      try {
        const { vault: next, recoveryKey } = await replaceRecoveryKey(s.vault, extractable);
        await uploadVault(next);
        await modal<void>('Your new recovery key', (close) => recoveryKeyPanel({ recoveryKey, onDone: () => close(), doneLabel: 'I saved it' }), undefined, { wide: true });
      } catch (e) {
        toast(describe(e), { error: true });
      }
    },

    exportMarkdown: async () => {
      const ok = await confirmDialog({
        title: 'Export as Markdown?',
        body: 'The .zip file is not encrypted. Anyone who gets the file can read every note in it.',
        confirm: 'Download .zip',
      });
      if (!ok) return;
      await s.flush();
      const used = new Set<string>();
      const enc = new TextEncoder();
      const live = [...s.notes.values()].filter((n) => n.deletedAt === null).sort((a, b) => a.createdAt - b.createdAt);
      download(`lemma-notes-${today()}.zip`, zip(live.map((n) => ({ name: safeFileName(n.title, used), data: enc.encode(noteToMarkdown(n)), date: new Date(n.updatedAt) }))), 'application/zip');
      toast(`Exported ${live.length} notes.`);
    },

    exportBackup: async () => {
      const { vault, envs } = await s.backupData();
      download(`lemma-backup-${today()}.json`, makeBackup(vault, envs), 'application/json');
      toast('Encrypted backup downloaded. It opens with the passphrase you have today.');
    },

    importFiles: async () => {
      const files = await pickFiles('.md,.markdown,.txt,.json,text/markdown,text/plain,application/json', true);
      if (!files.length) return;
      const notes: Note[] = [];
      for (const f of files.slice(0, 1000)) {
        if (f.size > 20 * 1024 * 1024) {
          toast(`${f.name} is larger than 20 MB and was skipped.`, { error: true });
          continue;
        }
        const text = await f.text();
        try {
          if (/\.json$/i.test(f.name)) {
            const backup = parseBackup(text);
            let key: CryptoKey | null = backup.vault.dekId === s.dekId ? s.key : null;
            if (!key) {
              const ok = await passphraseDialog({
                title: 'Open backup',
                body: `${f.name} was made with a different vault. Enter the passphrase it used.`,
                confirm: 'Open',
                check: async (p) => {
                  try {
                    key = await unlockWithPassphrase(backup.vault, p);
                    return null;
                  } catch (e) {
                    return describe(e);
                  }
                },
              });
              if (!ok || !key) continue;
            }
            for (const env of backup.notes) notes.push(await decryptNote(key, env));
          } else {
            const m = parseMarkdownFile(f.name, text);
            const now = Date.now();
            notes.push({ id: newNoteId(), ...m, createdAt: now, updatedAt: now, deletedAt: null });
          }
        } catch (e) {
          toast(`${f.name}: ${describe(e)}`, { error: true });
        }
      }
      const added = s.addNotes(notes);
      toast(added ? `Imported ${added} note${added === 1 ? '' : 's'}.` : 'Nothing new to import.');
    },

    signOut: async () => {
      await s.flush();
      if (auth.connected()) await s.syncNow().catch(() => {});
      const pending = (await s.cache.all()).filter((r) => r.dirty).length;
      const ok = await confirmDialog(
        pending
          ? {
              title: 'Some changes are not in Drive yet',
              body: `${pending} change(s) exist only on this device. If you sign out now, they are lost. Connect to Google and wait for “Synced” to keep them.`,
              confirm: 'Sign out and lose them',
              danger: true,
            }
          : { title: 'Sign out on this device?', body: 'The encrypted copy is removed from this browser. Your notes stay in Google Drive.', confirm: 'Sign out' },
      );
      if (!ok) return;
      const id = s.account.id;
      await teardown();
      await auth.revoke();
      caches.get(id)?.close();
      caches.delete(id);
      await LocalCache.destroy(id);
      saveAccount(null);
      location.replace(BASE);
    },

    eraseAll: async () => {
      if (!needGoogle()) return;
      const ok = await confirmDialog({
        title: 'Erase everything?',
        body: 'Every note and your vault are deleted from Google Drive and from this device. Other devices will also lose access. This cannot be undone.',
        confirm: 'Erase everything',
        danger: true,
        typeToConfirm: 'erase',
      });
      if (!ok) return;
      const id = s.account.id;
      const d = s.drive;
      await teardown();
      show(loadingScreen('Erasing…'));
      try {
        for (const f of await d.list()) await d.remove(f.id);
      } catch (e) {
        toast(`Could not erase everything from Drive: ${describe(e)}`, { error: true });
        return route();
      }
      await auth.revoke();
      caches.get(id)?.close();
      caches.delete(id);
      await LocalCache.destroy(id);
      saveAccount(null);
      location.replace(BASE);
    },
  };
}

// ---------- page-level wiring ----------

function wirePage() {
  let last = 0;
  const touch = () => {
    const now = Date.now();
    if (now - last > 2000) {
      last = now;
      session?.touch();
    }
  };
  for (const ev of ['keydown', 'pointerdown', 'pointermove', 'wheel', 'touchstart', 'input']) addEventListener(ev, touch, { passive: true, capture: true });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void session?.flush();
  });
  addEventListener('pagehide', () => void session?.flush());
  addEventListener('beforeunload', (e) => {
    if (session?.hasPendingEdits()) e.preventDefault();
  });
}

function registerServiceWorker() {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  const tt = (window as unknown as { trustedTypes?: { createPolicy: (n: string, p: object) => { createScriptURL: (u: string) => string } } }).trustedTypes;
  const policy = tt?.createPolicy('lemma-sw', {
    createScriptURL: (u: string) => {
      if (u !== `${BASE}sw.js`) throw new TypeError('Blocked script URL');
      return u;
    },
  });
  const url = policy ? policy.createScriptURL(`${BASE}sw.js`) : `${BASE}sw.js`;
  navigator.serviceWorker.register(url as unknown as string, { scope: BASE }).catch(() => {
    /* offline support unavailable; app still works */
  });
}

async function main() {
  // Some hosts (GitHub Pages) cannot send frame-blocking headers. Refuse to run inside a frame,
  // so no other site can overlay Lemma and trick clicks (clickjacking).
  if (window.top !== window.self) return;
  applyPrefs();
  wirePage();
  registerServiceWorker();
  const clientId = import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined;
  if (!isValidClientId(clientId)) return show(configMissingScreen());
  auth = new GoogleAuth();
  if ((await acquireTabLock()) === 'busy') {
    return show(
      busyTabScreen(async () => {
        await acquireTabLock(true);
        await route();
      }),
    );
  }
  await route();
}

void main().catch((e) => show(messageScreen('Lemma could not start', describe(e), { label: 'Reload', run: () => location.reload() })));
