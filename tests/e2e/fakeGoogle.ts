// Fake Google OAuth + Drive v3 (appDataFolder) for end-to-end tests, served through Playwright routing.
import type { BrowserContext, Route } from '@playwright/test';

export const TEST_CLIENT_ID = '123456789012-abcdefghijklmnop0123456789abcdef.apps.googleusercontent.com';
const SCOPE = 'https://www.googleapis.com/auth/drive.appdata';

interface File {
  id: string;
  name: string;
  createdTime: string;
  modifiedTime: string;
  content: string;
}

export class FakeGoogle {
  files = new Map<string, File>();
  tokens = new Set<string>();
  requests: { method: string; url: string; body: string }[] = [];
  private clock = Date.UTC(2026, 5, 1);
  private seq = 0;
  constructor(readonly user = { permissionId: 'perm_e2e_user_1', emailAddress: 'ada@example.com', displayName: 'Ada' }) {}

  private tick() {
    this.clock += 1000;
    return new Date(this.clock).toISOString();
  }

  allContent(): string {
    return [...this.files.values()].map((f) => `${f.name}\n${f.content}`).join('\n');
  }

  /** Simulate a Cloud project where the Drive API was never enabled. */
  driveDisabled = false;
  /** URLs of the documents that loaded Google's sign-in script. Must only ever be the sign-in window. */
  gisLoadedBy: string[] = [];

  async attach(ctx: BrowserContext) {
    await ctx.route('https://accounts.google.com/gsi/client', (route) => {
      this.gisLoadedBy.push(route.request().frame().url());
      return route.fulfill({ status: 200, body: FAKE_GIS, headers: { 'content-type': 'text/javascript' } });
    });
    await ctx.route('https://accounts.google.com/gsi/fake-token**', (route) => this.mintToken(route));
    await ctx.route('https://www.googleapis.com/**', (route) => this.drive(route));
    await ctx.route('https://oauth2.googleapis.com/**', (route) => route.fulfill({ status: 200, body: '', headers: cors() }));
  }

  private async mintToken(route: Route) {
    const q = new URL(route.request().url()).searchParams;
    if (q.get('client_id') !== TEST_CLIENT_ID || q.get('scope') !== SCOPE) return json(route, 400, { error: 'invalid_request' });
    const token = `ya29.fake-${++this.seq}-${Math.random().toString(36).slice(2)}-token`;
    this.tokens.add(token);
    return json(route, 200, { access_token: token, token_type: 'Bearer', expires_in: 3599, scope: SCOPE });
  }

  private async drive(route: Route) {
    const req = route.request();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors() });
    const url = new URL(req.url());
    const body = req.postData() ?? '';
    this.requests.push({ method: req.method(), url: url.pathname + url.search, body });
    const auth = (await req.allHeaders())['authorization'] ?? '';
    if (!this.tokens.has(auth.replace(/^Bearer /, ''))) return json(route, 401, { error: { message: 'unauthorized' } });
    if (this.driveDisabled) {
      return json(route, 403, {
        error: {
          code: 403,
          message: 'Google Drive API has not been used in project 1234 before or it is disabled.',
          errors: [{ reason: 'accessNotConfigured' }],
          status: 'PERMISSION_DENIED',
        },
      });
    }

    const p = url.pathname;
    const fields = (f: File) => ({ id: f.id, name: f.name, createdTime: f.createdTime, modifiedTime: f.modifiedTime });
    if (p === '/drive/v3/about') return json(route, 200, { user: this.user });
    if (p === '/drive/v3/files' && req.method() === 'GET') {
      if (url.searchParams.get('spaces') !== 'appDataFolder') return json(route, 403, { error: { message: 'only appData' } });
      return json(route, 200, { files: [...this.files.values()].map(fields) });
    }
    let m = /^\/drive\/v3\/files\/([^/]+)$/.exec(p);
    if (m) {
      const f = this.files.get(decodeURIComponent(m[1]!));
      if (!f) return json(route, 404, { error: { message: 'not found' } });
      if (req.method() === 'DELETE') {
        this.files.delete(f.id);
        return route.fulfill({ status: 204, headers: cors() });
      }
      if (url.searchParams.get('alt') === 'media') return route.fulfill({ status: 200, body: f.content, headers: { ...cors(), 'content-type': 'application/json' } });
      return json(route, 200, fields(f));
    }
    if (p === '/upload/drive/v3/files' && req.method() === 'POST') {
      const { meta, content } = parseMultipart(req.headers()['content-type'] ?? '', body);
      if (!Array.isArray(meta.parents) || meta.parents[0] !== 'appDataFolder') return json(route, 400, { error: { message: 'must be appData' } });
      const t = this.tick();
      const f: File = { id: `file${++this.seq}`, name: String(meta.name), createdTime: t, modifiedTime: t, content };
      this.files.set(f.id, f);
      return json(route, 200, fields(f));
    }
    m = /^\/upload\/drive\/v3\/files\/([^/]+)$/.exec(p);
    if (m && req.method() === 'PATCH') {
      const f = this.files.get(decodeURIComponent(m[1]!));
      if (!f) return json(route, 404, { error: { message: 'not found' } });
      f.content = parseMultipart(req.headers()['content-type'] ?? '', body).content;
      f.modifiedTime = this.tick();
      return json(route, 200, fields(f));
    }
    return json(route, 400, { error: { message: `unhandled ${req.method()} ${p}` } });
  }
}

/** Stand-in for Google Identity Services' token client. Like the real one, it needs a user click. */
const FAKE_GIS = `
window.google = { accounts: { oauth2: { initTokenClient(cfg) {
  return { requestAccessToken() {
    if (!navigator.userActivation.isActive) { cfg.error_callback && cfg.error_callback({ type: 'popup_failed_to_open' }); return; }
    fetch('https://accounts.google.com/gsi/fake-token?client_id=' + encodeURIComponent(cfg.client_id) + '&scope=' + encodeURIComponent(cfg.scope))
      .then((r) => r.json())
      .then((t) => cfg.callback(t), () => cfg.error_callback && cfg.error_callback({ type: 'unknown' }));
  } };
} } } };`;

function cors() {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'authorization, content-type',
    'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  };
}

function json(route: Route, status: number, data: unknown) {
  return route.fulfill({ status, body: JSON.stringify(data), headers: { ...cors(), 'content-type': 'application/json' } });
}

function parseMultipart(contentType: string, body: string): { meta: Record<string, unknown>; content: string } {
  const boundary = /boundary=([^;]+)/.exec(contentType)?.[1];
  if (!boundary) throw new Error('no boundary');
  const parts = body.split(`--${boundary}`).slice(1, -1);
  const payload = (part: string) => part.slice(part.indexOf('\r\n\r\n') + 4).replace(/\r\n$/, '');
  return { meta: JSON.parse(payload(parts[0]!)) as Record<string, unknown>, content: payload(parts[1]!) };
}
