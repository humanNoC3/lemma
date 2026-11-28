// Google sign-in without loading any third-party script into this page.
// OAuth 2.0 token flow in a popup → Google redirects to /auth/callback/ (same origin) → token handed back
// over a same-origin BroadcastChannel. The token lives only in this tab's memory and expires in ≤1 hour.
// If popups are blocked (or in an iOS home-screen app) it falls back to a full-page redirect.

import { randomId } from '../util/bytes';

export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const CHANNEL = 'lemma-oauth';
const REDIRECT_STATE_KEY = 'lemma.oauth.state';
const REDIRECT_RESULT_KEY = 'lemma.oauth.result';

export interface Token {
  accessToken: string;
  expiresAt: number;
}

export interface OAuthMessage {
  state: string;
  access_token?: string | null;
  expires_in?: string | null;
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

export function redirectUri(): string {
  return `${location.origin}/auth/callback/`;
}

/** Validates what came back from Google. Throws on anything unexpected. */
export function tokenFromMessage(msg: OAuthMessage, now = Date.now()): Token {
  if (msg.error) {
    throw new AuthCancelledError(
      msg.error === 'access_denied' ? 'You did not allow access to Google Drive, so Lemma cannot sync.' : `Google sign-in failed (${msg.error}).`,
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

  constructor(private readonly clientId: string) {}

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

  private authUrl(state: string, opts: { loginHint?: string; selectAccount?: boolean }): string {
    const q = new URLSearchParams({
      client_id: this.clientId,
      redirect_uri: redirectUri(),
      response_type: 'token',
      scope: DRIVE_SCOPE,
      state,
      include_granted_scopes: 'false',
    });
    if (opts.selectAccount) q.set('prompt', 'select_account');
    else if (opts.loginHint) q.set('login_hint', opts.loginHint);
    return `${AUTH_URL}?${q}`;
  }

  /**
   * Must be called directly inside a click/submit handler (before any await) so the popup is allowed.
   */
  connect(opts: { loginHint?: string; selectAccount?: boolean; signal?: AbortSignal } = {}): Promise<Token> {
    const standaloneIOS =
      /iPad|iPhone|iPod/.test(navigator.userAgent) && (navigator as Navigator & { standalone?: boolean }).standalone === true;
    const popupState = `p.${randomId(24)}`;
    const popup = standaloneIOS ? null : window.open(this.authUrl(popupState, opts), 'lemma-google', 'popup,width=520,height=700');
    if (!popup) {
      const state = `r.${randomId(24)}`;
      sessionStorage.setItem(REDIRECT_STATE_KEY, state);
      location.assign(this.authUrl(state, opts));
      return new Promise(() => {}); // page is navigating away
    }
    return new Promise<Token>((resolve, reject) => {
      const bc = new BroadcastChannel(CHANNEL);
      const cleanup = () => {
        clearTimeout(timer);
        bc.close();
        opts.signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        cleanup();
        reject(new AuthCancelledError());
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new AuthCancelledError('Google sign-in took too long. Try again.'));
      }, 5 * 60_000);
      opts.signal?.addEventListener('abort', onAbort);
      bc.onmessage = (ev: MessageEvent<OAuthMessage>) => {
        if (!ev.data || typeof ev.data !== 'object' || ev.data.state !== popupState) return;
        cleanup();
        try {
          const t = tokenFromMessage(ev.data);
          this.set(t);
          resolve(t);
        } catch (e) {
          reject(e);
        }
      };
    });
  }

  /** After a full-page redirect sign-in: pick up the token the callback page left for us (once). */
  consumeRedirectResult(): Token | null {
    let raw: string | null = null;
    try {
      raw = sessionStorage.getItem(REDIRECT_RESULT_KEY);
      sessionStorage.removeItem(REDIRECT_RESULT_KEY);
    } catch {
      return null;
    }
    if (!raw) return null;
    const t = tokenFromMessage(JSON.parse(raw) as OAuthMessage);
    this.set(t);
    return t;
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

export const OAUTH_KEYS = { CHANNEL, REDIRECT_STATE_KEY, REDIRECT_RESULT_KEY };
