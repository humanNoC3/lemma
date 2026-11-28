import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeGoogle } from './fakeGoogle';

const PASS = 'violet ink graph paper proof';
const NEW_PASS = 'a different long passphrase';

/** Collects every CSP / Trusted Types violation and uncaught error, in all tabs and popups. */
function watch(ctx: BrowserContext) {
  const problems: string[] = [];
  const hook = (p: Page) => {
    p.on('console', (m) => {
      const t = m.text();
      if (/Content Security Policy|Trusted Type|Refused to/i.test(t)) problems.push(`[${p.url()}] ${t}`);
    });
    p.on('pageerror', (e) => problems.push(`[${p.url()}] pageerror: ${e.message}`));
  };
  ctx.on('page', hook);
  return problems;
}

async function newDevice(browser: import('@playwright/test').Browser, g: FakeGoogle, opts: Parameters<typeof browser.newContext>[0] = {}) {
  const ctx = await browser.newContext(opts);
  await g.attach(ctx);
  const problems = watch(ctx);
  const page = await ctx.newPage();
  await page.goto('./');
  return { ctx, page, problems };
}

/** Click something in Lemma that opens the sign-in window, then approve in that window. */
async function viaGoogle(page: Page, action: () => Promise<void>) {
  const popupP = page.waitForEvent('popup');
  await action();
  const popup = await popupP;
  await expect(popup.getByRole('heading', { name: 'Connect Google Drive' })).toBeVisible();
  // The sign-in window cannot reach the notes window.
  expect(await popup.evaluate(() => window.opener)).toBeNull();
  const closed = popup.waitForEvent('close');
  await popup.getByRole('button', { name: 'Continue with Google' }).click();
  await closed;
}

const signIn = (page: Page) => viaGoogle(page, () => page.getByRole('button', { name: 'Continue with Google' }).click());

async function createVault(page: Page): Promise<string> {
  await signIn(page);
  await expect(page.getByRole('heading', { name: 'Choose a passphrase' })).toBeVisible();
  await page.getByLabel('Passphrase', { exact: true }).fill(PASS);
  await page.getByLabel('Type it again').fill(PASS);
  await page.getByRole('button', { name: 'Create my vault' }).click();
  await page.locator('.recovery-key span').first().waitFor();
  const key = (await page.locator('.recovery-key span').allTextContents()).join('-');
  expect(key).toMatch(/^([0-9A-Z]{4}-){7}[0-9A-Z]{4}$/);
  const done = page.getByRole('button', { name: /I saved it/ });
  await expect(done).toBeDisabled();
  await page.getByLabel(/last 4 characters/).fill(key.slice(-4));
  await done.click();
  await expect(page.locator('.note-item .t')).toHaveText(['Welcome to Lemma']);
  return key;
}

const synced = (page: Page) => expect(page.locator('.sync-status')).toHaveText('Synced to Google Drive', { timeout: 15_000 });

test('full journey: create vault, write, sync, lock, second device, recovery', async ({ browser }) => {
  const g = new FakeGoogle();
  const A = await newDevice(browser, g);
  const recoveryKey = await createVault(A.page);
  await expect(A.page.getByLabel('Title')).toHaveValue('Welcome to Lemma'); // desktop opens the first note
  await synced(A.page);

  // Drive holds only ciphertext.
  expect([...g.files.values()].map((f) => f.name).sort()).toEqual(expect.arrayContaining(['vault.json']));
  expect(g.files.size).toBe(2);
  expect(g.allContent()).not.toContain('Welcome to Lemma');
  expect(g.allContent()).not.toContain('encrypted on this device');
  // Only appDataFolder was ever used.
  for (const r of g.requests) if (r.url.startsWith('/drive/v3/files?')) expect(r.url).toContain('spaces=appDataFolder');

  // ---- write a note with math, a checklist and hostile HTML ----
  const page = A.page;
  await page.getByRole('button', { name: 'New note' }).first().click();
  await page.getByLabel('Title').fill('Spectral theorem');
  await page.getByLabel('Note text (Markdown and LaTeX)').fill(
    [
      'Every symmetric $A \\in \\mathbb{R}^{n\\times n}$ has an orthonormal eigenbasis.',
      '',
      '$$A = Q\\Lambda Q^{\\mathsf T}$$',
      '',
      '- [ ] prove it',
      '- [ ] find a counterexample for non-symmetric',
      '',
      '<img src=x onerror="window.__pwned=1"> [bad](javascript:window.__pwned=2) ![t](https://tracker.example/p.png)',
    ].join('\n'),
  );
  const preview = page.locator('.preview');
  await expect(preview.locator('.katex')).toHaveCount(2); // one inline, one display
  await expect(preview.locator('.katex-display')).toHaveCount(1);
  expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
  await expect(preview.locator('img')).toHaveCount(0);
  await expect(preview).toContainText('<img src=x onerror="window.__pwned=1">'); // shown as text
  await expect(preview.locator('a[href^="javascript"]')).toHaveCount(0);

  // Tick a checkbox in the preview: the source changes.
  await preview.locator('input.lm-task').first().check();
  await expect(page.getByLabel('Note text (Markdown and LaTeX)')).toHaveValue(/- \[x\] prove it/);

  // Tags + filter + search.
  await page.getByLabel('Add tag').fill('linear algebra');
  await page.getByLabel('Add tag').press('Enter');
  await expect(page.locator('.tags-edit .tag')).toHaveText(['#linear-algebra']);
  await page.locator('.filters .chip', { hasText: '#linear-algebra' }).click();
  await expect(page.locator('.note-item')).toHaveCount(1);
  await page.locator('.filters .chip', { hasText: 'All' }).click();
  await page.keyboard.press('Control+k');
  await page.keyboard.type('eigenbasis');
  await expect(page.locator('.note-item')).toHaveCount(1);
  await expect(page.locator('.note-item .t')).toHaveText('Spectral theorem');
  await page.getByLabel('Search notes').press('Escape');
  await expect(page.locator('.note-item')).toHaveCount(2);

  // Pin highlights it and sorts it first.
  await page.locator('.note-item', { hasText: 'Spectral theorem' }).click();
  await page.getByRole('button', { name: 'Pin' }).click();
  await expect(page.locator('.note-item').first()).toHaveClass(/pinned/);

  // Trash + undo.
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Move to Trash' }).click();
  await expect(page.locator('.note-item')).toHaveCount(1);
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.locator('.note-item')).toHaveCount(2);

  await synced(page);
  expect(g.allContent()).not.toContain('Spectral');
  expect(g.allContent()).not.toContain('eigenbasis');
  expect(g.allContent()).not.toContain('linear-algebra');

  // ---- lock / unlock ----
  await page.getByRole('button', { name: /Lock now/ }).click();
  await expect(page.getByText('Your notes are locked.')).toBeVisible();
  await expect(page.locator('.note-item')).toHaveCount(0);
  await page.getByLabel('Passphrase').fill('wrong passphrase here');
  await page.getByRole('button', { name: 'Unlock' }).click();
  await expect(page.getByRole('alert')).toHaveText('That passphrase is not correct.');
  await page.getByLabel('Passphrase').fill(PASS);
  await page.getByRole('button', { name: 'Unlock' }).click();
  await expect(page.locator('.note-item')).toHaveCount(2);

  // ---- second device sees the same notes ----
  const B = await newDevice(browser, g);
  await signIn(B.page);
  await expect(B.page.getByText('Your notes are locked.')).toBeVisible();
  await B.page.getByLabel('Passphrase').fill(PASS);
  await B.page.getByRole('button', { name: 'Unlock' }).click();
  await expect(B.page.locator('.note-item')).toHaveCount(2);
  await B.page.locator('.note-item', { hasText: 'Spectral theorem' }).click();
  await expect(B.page.getByLabel('Note text (Markdown and LaTeX)')).toHaveValue(/- \[x\] prove it/);

  // Edit on B → appears on A.
  await B.page.getByLabel('Title').fill('Spectral theorem (real case)');
  await synced(B.page);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.locator('.note-item .t', { hasText: 'Spectral theorem (real case)' })).toBeVisible({ timeout: 15_000 });

  // ---- recovery key on a third device sets a new passphrase everywhere ----
  const C = await newDevice(browser, g);
  await signIn(C.page);
  await C.page.getByRole('button', { name: 'Forgot passphrase?' }).click();
  await C.page.getByLabel('Recovery key').fill(recoveryKey.toLowerCase().replace(/-/g, ' '));
  await C.page.getByLabel('New passphrase', { exact: true }).fill(NEW_PASS);
  await C.page.getByLabel('Type it again').fill(NEW_PASS);
  await C.page.getByRole('button', { name: 'Set new passphrase' }).click();
  await expect(C.page.locator('.note-item')).toHaveCount(2);

  // A picks up the new vault on its next sync; old passphrase stops working there.
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await synced(page);
  await page.keyboard.press('Alt+l');
  await page.getByLabel('Passphrase').fill(PASS);
  await page.getByRole('button', { name: 'Unlock' }).click();
  await expect(page.getByRole('alert')).toHaveText('That passphrase is not correct.');
  await page.getByLabel('Passphrase').fill(NEW_PASS);
  await page.getByRole('button', { name: 'Unlock' }).click();
  await expect(page.locator('.note-item')).toHaveCount(2);

  for (const d of [A, B, C]) expect(d.problems, d.problems.join('\n')).toEqual([]);
  // Google's sign-in script only ever loaded in the separate sign-in window, never next to notes.
  expect(g.gisLoadedBy.length).toBeGreaterThan(0);
  for (const u of g.gisLoadedBy) expect(new URL(u).pathname).toMatch(/\/auth\/google\/$/);
  await Promise.all([A.ctx.close(), B.ctx.close(), C.ctx.close()]);
});

test('offline edits are kept and sync when back online', async ({ browser }) => {
  const g = new FakeGoogle();
  const A = await newDevice(browser, g);
  await createVault(A.page);
  await synced(A.page);
  const page = A.page;
  await A.ctx.setOffline(true);
  await page.getByRole('button', { name: 'New note' }).first().click();
  await page.getByLabel('Title').fill('Written on a plane');
  await expect(page.locator('.sync-status')).toHaveText('Offline. Saved on this device');
  expect(g.files.size).toBe(2);
  await A.ctx.setOffline(false);
  await synced(page);
  expect(g.files.size).toBe(3);
  expect(g.allContent()).not.toContain('plane');
  expect(A.problems, A.problems.join('\n')).toEqual([]);
  await A.ctx.close();
});

test('phone layout: list, open, back', async ({ browser }) => {
  const g = new FakeGoogle();
  const P = await newDevice(browser, g, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await createVault(P.page);
  const page = P.page;
  // Phones start on the list.
  await expect(page.locator('.pane')).toBeHidden();
  await page.locator('.note-item').click();
  await expect(page.locator('.rail')).toBeHidden();
  await expect(page.getByLabel('Title')).toHaveValue('Welcome to Lemma');
  await page.getByRole('button', { name: 'Back to notes' }).click();
  await expect(page.locator('.pane')).toBeHidden();
  await expect(page.locator('.note-item')).toHaveCount(1);
  const width = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(width).toBeLessThanOrEqual(390);
  expect(P.problems, P.problems.join('\n')).toEqual([]);
  await P.ctx.close();
});

test('settings: change passphrase, backup and re-import, Markdown export, sign out', async ({ browser }) => {
  const g = new FakeGoogle();
  const A = await newDevice(browser, g);
  const page = A.page;
  await createVault(page);
  await synced(page);
  const dir = mkdtempSync(join(tmpdir(), 'lemma-e2e-'));

  // Change passphrase.
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Change passphrase' }).click();
  const dlg = page.getByRole('dialog');
  await dlg.getByLabel('Current passphrase').fill(PASS);
  await dlg.getByLabel('New passphrase', { exact: true }).fill(NEW_PASS);
  await dlg.getByLabel('Type the new one again').fill(NEW_PASS);
  await dlg.getByRole('button', { name: 'Change passphrase' }).click();
  await expect(page.getByText('Passphrase changed on all your devices.')).toBeVisible();

  // Encrypted backup: ciphertext only.
  await page.getByRole('button', { name: 'Settings' }).click();
  const [backup] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Encrypted backup' }).click()]);
  const backupFile = join(dir, 'backup.json');
  await backup.saveAs(backupFile);
  const backupText = readFileSync(backupFile, 'utf8');
  expect(JSON.parse(backupText).format).toBe('lemma-backup');
  expect(backupText).not.toContain('Welcome to Lemma');

  // Markdown export: a valid zip with the note in plain text (after a warning).
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Markdown (.zip)' }).click();
  await expect(page.getByRole('dialog')).toContainText('not encrypted');
  const [zipDl] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download .zip' }).click()]);
  const zipFile = join(dir, 'notes.zip');
  await zipDl.saveAs(zipFile);
  expect(execFileSync('unzip', ['-p', zipFile, 'Welcome to Lemma.md']).toString()).toContain('title: "Welcome to Lemma"');

  // Delete forever, then restore from the encrypted backup.
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Move to Trash' }).click();
  await page.locator('.filters .chip', { hasText: 'Trash' }).click();
  await page.locator('.note-item').click();
  await page.locator('.trash-banner').getByRole('button', { name: 'Delete forever' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete forever' }).click();
  await expect(page.locator('.note-item')).toHaveCount(0);
  await synced(page);
  expect(g.files.size).toBe(1); // only vault.json left in Drive

  await page.getByRole('button', { name: 'Settings' }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Import' }).click();
  await (await chooser).setFiles(backupFile);
  await expect(page.locator('.note-item .t')).toHaveText(['Welcome to Lemma']);
  await synced(page);
  expect(g.files.size).toBe(2);

  // New passphrase works after locking.
  await page.keyboard.press('Alt+l');
  await page.getByLabel('Passphrase').fill(NEW_PASS);
  await page.getByRole('button', { name: 'Unlock' }).click();
  await expect(page.locator('.note-item')).toHaveCount(1);

  // Sign out wipes this device's copy.
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Sign out on this device' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
  expect(await page.evaluate(async () => (await indexedDB.databases()).length)).toBe(0);
  expect(await page.evaluate(() => localStorage.getItem('lemma.account'))).toBeNull();
  expect(A.problems, A.problems.join('\n')).toEqual([]);
  await A.ctx.close();
});

test('opens and unlocks with no internet after the first visit', async ({ browser }) => {
  const g = new FakeGoogle();
  const ctx = await browser.newContext({ serviceWorkers: 'allow' });
  await g.attach(ctx);
  const problems = watch(ctx);
  const page = await ctx.newPage();
  await page.goto('./');
  await createVault(page);
  await synced(page);
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await page.reload();
  await expect(page.getByText('Your notes are locked.')).toBeVisible();
  expect(await page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);

  await ctx.setOffline(true);
  await page.reload();
  await expect(page.getByText('Your notes are locked.')).toBeVisible();
  const popups: Page[] = [];
  ctx.on('page', (p) => popups.push(p));
  await page.getByLabel('Passphrase').fill(PASS);
  await page.getByRole('button', { name: 'Unlock' }).click();
  await expect(page.locator('.note-item .t')).toHaveText(['Welcome to Lemma']);
  await expect(page.locator('.sync-status')).toHaveText('Offline. Saved on this device');
  expect(popups).toHaveLength(0); // no pointless Google popup while offline
  expect(problems, problems.join('\n')).toEqual([]);
  await ctx.close();
});

test('app shell uses strict security headers', async ({ request }) => {
  const res = await request.get('./');
  const h = res.headers();
  expect(h['content-security-policy']).toContain("default-src 'none'");
  expect(h['content-security-policy']).toContain("script-src 'self'");
  expect(h['content-security-policy']).toContain("frame-ancestors 'none'");
  expect(h['content-security-policy']).toContain("require-trusted-types-for 'script'");
  expect(h['x-content-type-options']).toBe('nosniff');
  expect(h['referrer-policy']).toBe('no-referrer');
  expect(h['x-frame-options']).toBe('DENY');
  const html = await res.text();
  expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/); // no inline scripts
  expect(html).not.toMatch(/https?:\/\/(?!www\.googleapis\.com|oauth2\.googleapis\.com)[a-z0-9.-]+\.[a-z]{2,}\//i);
  expect(html).not.toContain('accounts.google.com');

  // The sign-in window has its own, narrower policy that allows only Google's sign-in script.
  const auth = await request.get('auth/google/');
  const csp = auth.headers()['content-security-policy'];
  expect(csp).toContain("script-src 'self' https://accounts.google.com/gsi/client");
  expect(csp).not.toContain('googleapis.com');
  expect(csp).toContain("frame-ancestors 'none'");
  expect((await request.get('sw.js')).headers()['content-security-policy']).toBe("default-src 'none'; connect-src 'self'");
});

test('refuses to run inside another site\'s frame, even without frame-blocking headers', async ({ browser, baseURL }) => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  // Simulate a host like GitHub Pages: strip X-Frame-Options and frame-ancestors.
  await ctx.route(`${baseURL}**`, async (route) => {
    if (route.request().resourceType() !== 'document') return route.continue();
    const res = await route.fetch();
    const headers = { ...res.headers() };
    delete headers['x-frame-options'];
    delete headers['content-security-policy'];
    return route.fulfill({ response: res, headers });
  });
  await ctx.route('https://evil.example/', (route) =>
    route.fulfill({ status: 200, contentType: 'text/html', body: `<iframe id=f src="${baseURL}" width=800 height=600></iframe>` }),
  );
  await page.goto('https://evil.example/');
  const frame = page.frameLocator('#f');
  await expect(frame.locator('#app')).toBeAttached();
  await page.waitForTimeout(800);
  await expect(frame.locator('#app > *')).toHaveCount(0);
  await expect(frame.getByRole('button')).toHaveCount(0);
  await ctx.close();
});

test('waiting for Google can be cancelled, and explains where the sign-in window is', async ({ browser }) => {
  const g = new FakeGoogle();
  const ctx = await browser.newContext();
  await g.attach(ctx);
  const page = await ctx.newPage();
  await page.goto('./');
  const popupP = page.waitForEvent('popup');
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  const popup = await popupP;
  await expect(page.getByText('Finish signing in in the small Lemma window.')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('alert')).toHaveText('Google sign-in was cancelled.');
  await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeEnabled();
  await expect(page.getByText('Finish signing in in the small Lemma window.')).toBeHidden();
  await expect.poll(() => popup.isClosed()).toBe(true);
  // Closing the sign-in window by hand also stops the wait.
  const popup2P = page.waitForEvent('popup');
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  await (await popup2P).close();
  await expect(page.getByRole('alert')).toHaveText('The sign-in window was closed.');
  await ctx.close();
});

test('a Drive problem after sign-in shows a clear message, never an endless spinner', async ({ browser }) => {
  const g = new FakeGoogle();
  g.driveDisabled = true;
  const D = await newDevice(browser, g);
  await signIn(D.page);
  await expect(D.page.getByRole('heading', { name: 'Could not open your Google Drive folder' })).toBeVisible();
  await expect(D.page.getByText('The Google Drive API is turned off')).toBeVisible();
  await expect(D.page.getByText('Opening your Google Drive folder…')).toBeHidden();
  // After the API is turned on, "Try again" continues to vault setup.
  g.driveDisabled = false;
  await D.page.getByRole('button', { name: 'Try again' }).click();
  await expect(D.page.getByRole('heading', { name: 'Choose a passphrase' })).toBeVisible();
  await D.ctx.close();
});

test('sign-in window refuses to run when not opened by Lemma', async ({ browser }) => {
  const g = new FakeGoogle();
  const ctx = await browser.newContext();
  await g.attach(ctx);
  const page = await ctx.newPage();
  await page.goto('auth/google/#s=bad');
  await expect(page.getByText('This sign-in window was not opened by Lemma.')).toBeVisible();
  expect(g.gisLoadedBy).toEqual([]);
  await ctx.close();
});

test('offline cache refuses a tampered app file', async ({ browser }) => {
  const g = new FakeGoogle();
  const ctx = await browser.newContext({ serviceWorkers: 'allow' });
  await g.attach(ctx);
  const page = await ctx.newPage();
  await page.goto('./');
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await page.reload();
  // Simulate a script poisoning the cache with altered app code.
  const poisoned = await page.evaluate(async () => {
    const script = document.querySelector<HTMLScriptElement>('script[type=module]')!.getAttribute('src')!;
    const name = (await caches.keys()).find((k) => k.startsWith('lemma-'))!;
    const cache = await caches.open(name);
    await cache.put(script, new Response('window.__evil = 1;', { headers: { 'Content-Type': 'text/javascript' } }));
    return script;
  });
  await ctx.setOffline(true);
  await page.reload().catch(() => {});
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => (window as unknown as { __evil?: number }).__evil)).toBeUndefined();
  await ctx.setOffline(false);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __evil?: number }).__evil)).toBeUndefined();
  // The bad entry was replaced with the genuine file.
  const ok = await page.evaluate(async (src) => {
    const name = (await caches.keys()).find((k) => k.startsWith('lemma-'))!;
    const hit = await (await caches.open(name)).match(src, { ignoreVary: true });
    return hit ? !(await hit.text()).includes('__evil') : true;
  }, poisoned);
  expect(ok).toBe(true);
  await ctx.close();
});
