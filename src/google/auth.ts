// Google sign-in, isolated from your notes.
//
// Google requires its Identity Services library (GIS) for browser sign-in. GIS is third-party code, so it
// never runs in the notes page. Instead:
//   1. The notes page opens /auth/google/ (same origin) in a small window, passing a random state.
//   2. That page first cuts its link back to the notes page (window.opener = null), then loads GIS.
//   3. After the person approves, it posts the token + state over a same-origin BroadcastChannel and closes.
//   4. The notes page accepts only a message with its exact state, and checks scope, type and expiry.
// The token lives only in this tab's memory (≤1 hour) and is revoked on sign-out.

import { randomId } from '../util/bytes';

export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
export const AUTH_CHANNEL = 'lemma-oauth';
export const AUTH_PAGE = `${import.meta.env.BASE_URL}auth/google/`;

export interface Token {
  accessToken: string;
  expiresAt: number;
}

export interface OAuthMessage {
  state: string;
  access_token?: string | null;
  expires_in?: string | number | null;
  scope?: string | null;
  token_type?: string | null;
  error?: string | null;
}

export class AuthCancelledError extends Error {
  constructor(message = 'Google sign-in was cancelled.') {
    super(message);
    this.name = 'AuthCancelledError';
  }
}

export function isValidClientId(id: string | undefined): id is string {
  return typeof id === 'string' && /^[0-9]{6,30}-[a-z0-9]{10,64}\.apps\.googleusercontent\.com$/.test(id);
}

export const isValidState = (s: unknown): s is string => typeof s === 'string' && /^[A-Za-z0-9_-]{20,64}$/.test(s);

/** Validates what came back from Google. Throws on anything unexpected. */
export function tokenFromMessage(msg: OAuthMessage, now = Date.now()): Token {
  if (msg.error) {
    throw new AuthCancelledError(
      msg.error === 'access_denied'
        ? 'You did not allow access to Google Drive, so Lemma cannot sync.'
        : msg.error === 'popup_closed'
          ? 'The Google window was closed before sign-in finished.'
          : `Google sign-in failed (${String(msg.error).slice(0, 80)}).`,
    );
  }
  const t = msg.access_token ?? '';
  if (!/^[A-Za-z0-9._~+/-]{20,4096}$/.test(t)) throw new Error('Google returned an invalid token.');
  if ((msg.token_type ?? '').toLowerCase() !== 'bearer') throw new Error('Google returned an unexpected token type.');
  const scopes = (msg.scope ?? '').split(/\s+/);
  if (!scopes.includes(DRIVE_SCOPE)) {
    throw new AuthCancelledError('Access to the Lemma folder in Google Drive was not allowed. Sign in again and tick the Drive box.');
  }
  const secs = Number(msg.expires_in);
  if (!Number.isFinite(secs) || secs <= 0 || secs > 86_400) throw new Error('Google returned an invalid expiry.');
  return { accessToken: t, expiresAt: now + secs * 1000 };
}

export class GoogleAuth {
  private token: Token | null = null;
  private listeners = new Set<() => void>();

  /** Current token if it has at least a minute left. */
  get(): string | null {
    if (this.token && this.token.expiresAt - 60_000 > Date.now()) return this.token.accessToken;
    return null;
  }

  connected(): boolean {
    return this.get() !== null;
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private set(t: Token | null) {
    this.token = t;
    for (const fn of this.listeners) fn();
  }

  /** Called on HTTP 401: forget the token so the UI offers "Reconnect". */
  invalidate() {
    if (this.token) this.set(null);
  }

  /** Must be called directly inside a click/submit handler (before any await) so the window may open. */
  connect(opts: { loginHint?: string; selectAccount?: boolean; signal?: AbortSignal } = {}): Promise<Token> {
    const state = randomId(24);
    const frag = new URLSearchParams({ s: state, a: opts.selectAccount ? '1' : '0' });
    if (opts.loginHint && !opts.selectAccount) frag.set('h', opts.loginHint);
    const w = window.open(`${AUTH_PAGE}#${frag}`, 'lemma-google-signin', 'popup,width=480,height=640');
    if (!w) {
      return Promise.reject(new AuthCancelledError('Your browser blocked the sign-in window. Allow pop-ups for this site, then try again.'));
    }
    return new Promise<Token>((resolve, reject) => {
      const bc = new BroadcastChannel(AUTH_CHANNEL);
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(poll);
        bc.close();
        opts.signal?.removeEventListener('abort', onAbort);
        fn();
      };
      const onAbort = () =>
        finish(() => {
          if (!w.closed) w.close();
          reject(new AuthCancelledError());
        });
      const timer = setTimeout(() => finish(() => reject(new AuthCancelledError('Google sign-in took too long. Try again.'))), 5 * 60_000);
      // If the person closes the sign-in window, stop waiting (small delay lets a final message arrive first).
      const poll = setInterval(() => {
        if (w.closed) setTimeout(() => finish(() => reject(new AuthCancelledError('The sign-in window was closed.'))), 800);
      }, 500);
      opts.signal?.addEventListener('abort', onAbort);
      bc.onmessage = (ev: MessageEvent<OAuthMessage>) => {
        if (!ev.data || typeof ev.data !== 'object' || ev.data.state !== state) return;
        finish(() => {
          try {
            const t = tokenFromMessage(ev.data);
            this.set(t);
            resolve(t);
          } catch (e) {
            reject(e);
          }
        });
      };
    });
  }

  /** Sign out: tell Google to revoke the token, then forget it. */
  async revoke(): Promise<void> {
    const t = this.token?.accessToken;
    this.set(null);
    if (!t) return;
    try {
      await fetch('https://oauth2.googleapis.com/revoke', {
        method: 'POST',
        mode: 'no-cors',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        body: new URLSearchParams({ token: t }),
      });
    } catch {
      /* offline: the token still expires within the hour */
    }
  }
}
