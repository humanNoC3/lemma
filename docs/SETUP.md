# Setup

Lemma is published automatically by GitHub Pages at
**`https://<your-github-name>.github.io/<repo>/`** every time `main` changes
(`.github/workflows/deploy.yml`). The only manual part is the Google sign-in ID.

## 1. Google sign-in ID (once, ~5 min)

Go to <https://console.cloud.google.com>.

1. **Create a project** (top bar → project picker → *New project*). Name: `Lemma`.
2. **Enable the Drive API**: *APIs & Services → Library* → **Google Drive API** → *Enable*.
3. **Consent screen**: *APIs & Services → OAuth consent screen* (newer consoles: *Google Auth Platform*).
   - App name `Lemma`, your email as support and developer contact. Audience: **External**.
   - *Data access / Scopes* → *Add scope* → `.../auth/drive.appdata`. Add nothing else.
   - *Audience / Test users* → add **your own Gmail address**.
     (Staying in *Testing* is fine for personal use. `drive.appdata` is non-sensitive, so no Google review is needed.)
4. **Create the client**: *Credentials* (or *Clients*) → *Create credentials → OAuth client ID*.
   - Type: **Web application**. Name: `Lemma web`.
   - **Authorized JavaScript origins**: `https://<your-github-name>.github.io` — no path, no trailing slash.
     Add `http://localhost:5173` too if you develop locally.
   - **Authorized redirect URIs**: leave empty.
   - Copy the **Client ID** (`…apps.googleusercontent.com`). It is public by design; there is no client secret.

## 2. Give the ID to the build

Put it in `.env.production` (it is public, not a secret) and push to `main`:

```
VITE_GOOGLE_CLIENT_ID=1234567890-abc….apps.googleusercontent.com
```

(First time only: *Settings → General → Danger Zone → Change visibility → Public*, and
*Settings → Pages → Source: GitHub Actions*. A free GitHub plan publishes Pages only from public repos.)

## 3. Use it

Open the site → **Continue with Google** → a small Lemma window opens → **Continue with Google** there →
choose a passphrase → **save the recovery key offline** → write.

Install as an app: Chrome/Edge address bar → *Install*; iPhone Safari → *Share → Add to Home Screen*;
Android Chrome → *Add to Home screen*.

---

## Local development

```bash
npm ci
```

```bash
cp .env.example .env.local
```

Put your Client ID in `.env.local`, then:

```bash
npm run dev
```

Open <http://localhost:5173>.

## Checks

```bash
npm run check
```

Type-check, unit tests (crypto, sync, XSS), build, browser tests with a fake Google, `npm audit`.
`BASE_PATH=/lemma/ npm run test:e2e` runs the browser tests in the GitHub Pages layout.

## Troubleshooting

| Symptom | Fix |
|---|---|
| “Almost ready … no Google Client ID” | `.env.production` missing or wrong (step 2) → fix it and push. |
| Google says `origin_mismatch` / “not a valid origin” | Origin must be exactly `https://<your-github-name>.github.io` (lowercase, no path). Wait 5 min after saving. |
| Google says “access blocked / app not verified” | Add your Gmail as a *Test user* (step 1.3). |
| “Your browser blocked the sign-in window” | Allow pop-ups for the site. |
| iPhone home-screen app does not finish sign-in | Use Lemma in Safari. (iOS keeps home-screen apps' windows separate.) |
| “Connect Google to sync” | Google sessions last 1 hour. Click it; notes were safe on the device meanwhile. |

## Optional: Cloudflare Pages (stronger headers)

GitHub Pages cannot send HTTP security headers. Cloudflare Pages can (the build writes `dist/_headers`):
connect the repo, build command `npm run build`, output `dist`, variables `VITE_GOOGLE_CLIENT_ID` and
`NODE_VERSION=22`, then add the `*.pages.dev` address as a JavaScript origin in Google.
