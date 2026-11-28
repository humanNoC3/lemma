# Security model

Goal: nobody except the passphrase holder can read notes — not Google, not the host, not a network attacker, not someone who steals the Drive files.

## Architecture

- **No server, no database.** Static files only. Nothing of ours to breach.
- **Browser ↔ Google directly.** Google requires its Identity Services library (GIS) for browser sign-in. GIS is third-party code, so it **never loads in the notes page**:
  1. The notes page opens `/auth/google/` in a small window with a random `state`.
  2. That window first runs `window.opener = null` (it can no longer reach the notes window), then loads GIS under its own narrow CSP (only `accounts.google.com/gsi/*`).
  3. GIS returns the token by `postMessage` (Google's secure response handling); the window posts it with the `state` over a same-origin `BroadcastChannel` and closes.
  4. The notes page accepts only its exact `state`, then checks token type, scope and expiry.

  Token lives in the notes tab's memory only (≤1 h), revoked on sign-out. The notes page's CSP does not allow any Google script.
- **Scope `drive.appdata` only.** Lemma sees only its own hidden folder; it cannot list or read any other Drive file, and other apps cannot read Lemma's folder.

## Cryptography (WebCrypto only, no crypto libraries)

| Item | Choice |
|---|---|
| Note encryption | AES-256-GCM, random 96-bit IV per save |
| Integrity binding | AAD = `lemma/note/v1/<noteId>/<rev>` — files cannot be swapped between notes |
| Data key (DEK) | random 256-bit, never stored unwrapped, non-extractable during use |
| Passphrase → key | PBKDF2-HMAC-SHA256, 600 000 iterations, 128-bit random salt, Unicode NFC |
| Recovery key | 160 random bits, Crockford base32; HKDF-SHA256 → wraps the same DEK |
| Downgrade guard | vault files with < 600 000 iterations or another hash are rejected |
| Length hiding | plaintext padded to 512-byte buckets |
| Validation | every file from Drive or disk is schema-checked before use |

Drive holds: `vault.json` (wrapped DEK ×2, salts) and `n_<random-id>.json` (ciphertext). Titles, tags, text, dates: all inside ciphertext.

## Browser hardening

- **CSP**: `default-src 'none'; script-src 'self'`; no inline scripts, no `eval`; `connect-src` only Google APIs; `img-src 'self' data: blob:` (remote images blocked — they would reveal when you read a note); `frame-ancestors 'none'`; `form-action 'none'`; `base-uri 'none'`; `object-src 'none'`.
- **Trusted Types enforced** — the only HTML sink is the Markdown preview.
- Preview pipeline: raw HTML in notes is **escaped** (shown as text) → KaTeX with `trust:false`, `maxExpand` → **DOMPurify** (no forms, iframes, SVG `<use>`, `foreignObject`, event handlers, `javascript:` URLs; inline styles only inside KaTeX output and never with `url()`).
- **Clickjacking**: refuses to run inside any frame (checked in code, so it also holds on hosts that cannot send headers).
- Other headers (where the host supports them, e.g. Cloudflare Pages via `_headers`): HSTS, `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `COOP same-origin-allow-popups`, `CORP same-origin`, restrictive `Permissions-Policy`.
- No analytics, trackers, CDNs or third-party fonts.
- One tab at a time (Web Locks) to avoid split-brain edits.
- **Tamper-checked offline cache**: the service worker stores the SHA-256 of every app file at build time and never serves a cached file that differs, so a script writing to CacheStorage cannot plant code. The service worker itself runs under `default-src 'none'; connect-src 'self'`.

## Data safety

- Autosave to an encrypted local cache (IndexedDB) within ~0.4 s; works offline.
- Sync never silently drops data: concurrent edits → both kept (“conflict copy”); edits beat deletions; uploads re-check Drive's version first; local writes are compare-and-swap.
- Trash keeps notes 30 days. Encrypted backup and Markdown export available.
- If the Drive vault is replaced or erased elsewhere, this device first saves its notes as an encrypted backup file.

## Auto-lock

After N minutes idle (default 10, setting 1–60): pending edits are saved, then the key and all decrypted notes are dropped and the UI is torn down.

## Hosting on GitHub Pages

GitHub Pages cannot send HTTP headers, so there the policy comes from the `<meta>` CSP in each page
(everything above except `frame-ancestors`; the in-code frame check covers that). `github.io` is HSTS-preloaded.

**Rule:** all GitHub Pages sites of one account share one origin (`<name>.github.io`). Do not publish any
other GitHub Pages site on the same account, or another site there would be treated as part of Lemma.
For a fully separate origin, use a custom domain or Cloudflare Pages.

## Limits (honest)

No software is unbreakable. Lemma does **not** protect against:

- Malware / keylogger on your device, or a malicious browser extension (extensions can read any page).
- A weak passphrase plus a stolen `vault.json` (offline guessing). Use 4–5 random words.
- Someone with your Google account replaying an **older** encrypted version of a note, or deleting files (they still cannot read or forge content).
- A compromised hosting/GitHub account serving altered code. Protect both with 2FA; review commits.
- Google's sign-in code runs on Lemma's origin (in its own window). In theory it could read the encrypted local cache or the Drive token — the same token Google itself issues. It cannot reach the key or decrypted notes, and cannot plant code in the app (see tamper-checked cache).
- JavaScript cannot reliably wipe memory; locking drops references and the garbage collector frees them.
- Metadata visible to Google: number of notes, approximate sizes (512-byte buckets), modification times.

## Supply chain

Five runtime dependencies (marked, DOMPurify, KaTeX, two font packages), exact versions, lockfile, `npm audit` clean, CI actions pinned to commit SHAs.

## Reporting

Open a private security advisory on the repository.
