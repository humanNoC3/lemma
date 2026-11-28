# Lemma

Private notes. Encrypted on your device, stored in your own Google Drive.

- **End-to-end encrypted** — AES-256-GCM; only your passphrase (or recovery key) opens it.
- **Google sign-in + Drive sync** — hidden app folder, minimal `drive.appdata` permission.
- **Markdown + LaTeX** — `$e^{i\pi}+1=0$`, checklists you can tick, tags, pin, search.
- **Focus mode**, dark “chalkboard” theme, graph-paper writing surface.
- **Works offline**, installable on phone and desktop (PWA).
- **Export** — encrypted backup or plain Markdown `.zip`; import both.
- **No server, no tracking, no third-party scripts.**

## Start

Published by GitHub Pages on every push to `main`. One-time Google sign-in setup: [docs/SETUP.md](docs/SETUP.md).

## Security

See [SECURITY.md](SECURITY.md) for the threat model, crypto details and honest limits.

## Develop

```bash
npm ci
```

```bash
npm run dev
```

```bash
npm run check
```

`check` = type-check + unit tests (crypto, sync conflicts, 35+ XSS payloads) + build + browser tests with a fake Google + `npm audit`.

## Layout

```
src/crypto/     vault, note encryption, recovery key
src/google/     OAuth popup flow, Drive appDataFolder client
src/sync/       sync engine (conflict-safe), local note repo
src/store/      IndexedDB cache (ciphertext only)
src/render/     Markdown → KaTeX → DOMPurify, checklist toggling
src/ui/         screens, workspace, settings
security-headers.ts   CSP + headers (→ dist/_headers)
```

## Keyboard

| Keys | Action |
|---|---|
| Ctrl/⌘ K | Search |
| Alt/⌥ N | New note |
| Ctrl/⌘ E | Write / Split / Read |
| Ctrl/⌘ . | Focus mode |
| Alt/⌥ L | Lock |
