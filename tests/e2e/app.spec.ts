import { expect, test, type BrowserContext, type Page } from '@playwright/test';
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
  await page.goto('/');
  return { ctx, page, problems };
}

async function createVault(page: Page): Promise<string> {
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  await expect(page.getByRole('heading', { name: 'Choose a passphrase' })).toBeVisible();
  await page.getByLabel('Passphrase', { exact: true }).fill(PASS);
  await page.getByLabel('Type it again').fill(PASS);
  await page.getByRole('button', { name: 'Create my vault' }).click();
  const key = (await page.locator('.recovery-key').textContent())!.trim();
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
  await B.page.getByRole('button', { name: 'Continue with Google' }).click();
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
  await C.page.getByRole('button', { name: 'Continue with Google' }).click();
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

test('app shell uses strict security headers', async ({ request }) => {
  const res = await request.get('/');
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
});
