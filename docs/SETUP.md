# Setup — about 15 minutes, once

You need: a Google account, a GitHub account, a free Cloudflare account.
Nothing here costs money.

Result: Lemma running at `https://<your-name>.pages.dev`, installable on phone and computer.

---

## 1. Put the code on GitHub

Create an **empty private** repository (no README), e.g. `lemma`. Push this project to it.

## 2. Google: create the sign-in client

Go to <https://console.cloud.google.com>.

1. **Create a project** (top bar → project picker → *New project*). Name: `Lemma`.
2. **Enable the Drive API**: *APIs & Services → Library* → search **Google Drive API** → *Enable*.
3. **Consent screen**: *APIs & Services → OAuth consent screen* (newer consoles: *Google Auth Platform*).
   - App name `Lemma`, your email as support and developer contact.
   - Audience: **External**.
   - *Data access / Scopes* → *Add scope* → `.../auth/drive.appdata` (“See, create, and delete its own configuration data in your Google Drive”). Add nothing else.
   - *Audience / Test users* → add **your own Gmail address**.
     (Leaving the app in *Testing* is fine for personal use. `drive.appdata` is a non-sensitive scope, so publishing later needs no Google security review.)
4. **Create the client**: *Credentials* (or *Clients*) → *Create credentials → OAuth client ID*.
   - Type: **Web application**. Name: `Lemma web`.
   - **Authorized JavaScript origins**: `http://localhost:5173` (add the live URL in step 4).
   - **Authorized redirect URIs**: leave empty (not used).
   - Copy the **Client ID** (`…apps.googleusercontent.com`). It is public by design; there is **no client secret** in this app.

## 3. Cloudflare Pages: publish

<https://dash.cloudflare.com> → *Workers & Pages → Create → Pages → Connect to Git* → pick your repo.

| Setting | Value |
|---|---|
| Framework preset | None |
| Build command | `npm run build` |
| Build output directory | `dist` |
| Environment variable | `VITE_GOOGLE_CLIENT_ID` = your Client ID |
| Environment variable | `NODE_VERSION` = `22` |

Deploy. You get a URL like `https://lemma-abc.pages.dev`.
Security headers ship automatically (`dist/_headers`).

## 4. Tell Google the live address

Back in the OAuth client (step 2.4), add the JavaScript origin `https://lemma-abc.pages.dev` (no trailing slash).

Save. Wait ~5 minutes for Google to apply it.

## 5. Use it

Open the URL → **Continue with Google** → a small Lemma sign-in window opens → **Continue with Google** there → choose a passphrase → **save the recovery key offline** → write.

Why two clicks: Google's sign-in code runs only in that separate window, never next to your decrypted notes.

Install as an app: Chrome/Edge address bar → *Install*; iPhone Safari → *Share → Add to Home Screen*; Android Chrome → *Add to Home screen*.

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

Runs: type-check, unit tests (crypto, sync, XSS), production build, browser tests (fake Google), `npm audit`.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Google says `origin_mismatch` / “not a valid origin” | Add the exact site address (e.g. `https://lemma-abc.pages.dev`) to *Authorized JavaScript origins*; wait 5 min. |
| Google says “access blocked / app not verified” | Add your Gmail as a *Test user* (step 2.3). |
| “Almost ready … no Google Client ID” | `VITE_GOOGLE_CLIENT_ID` missing in Cloudflare → set it, then *Retry deployment*. |
| “Your browser blocked the sign-in window” | Allow pop-ups for your Lemma site. |
| iPhone home-screen app does not finish sign-in | Open Lemma in Safari once to connect, or use it from Safari. (iOS keeps home-screen apps' windows separate.) |
| “Connect Google to sync” | Google sessions last 1 hour. Click it; your notes were safe on the device meanwhile. |

## Using your own domain (optional)

Cloudflare Pages → *Custom domains*. Then add that origin to the Google client like step 4.
