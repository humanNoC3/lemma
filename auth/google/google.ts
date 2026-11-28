// Sign-in window. Runs Google's library here, never in the notes page.
// First statement: cut the link to the window that opened us, so nothing loaded here can reach your notes.
window.opener = null;
// Never run inside a frame (clickjacking).
if (window.top !== window.self) throw new Error('Lemma sign-in refuses to run inside a frame.');

import '@fontsource/atkinson-hyperlegible-next/400.css';
import '@fontsource/atkinson-hyperlegible-next/800.css';
import '../../src/styles/signin.css';
import { AUTH_CHANNEL, DRIVE_SCOPE, isValidClientId, isValidState, type OAuthMessage } from '../../src/google/auth';

interface TokenResponse {
  access_token?: string;
  expires_in?: string | number;
  scope?: string;
  token_type?: string;
  error?: string;
}
interface Gis {
  accounts: {
    oauth2: {
      initTokenClient(cfg: {
        client_id: string;
        scope: string;
        include_granted_scopes: boolean;
        prompt: string;
        login_hint?: string;
        callback: (r: TokenResponse) => void;
        error_callback: (e: { type?: string; message?: string }) => void;
      }): { requestAccessToken(): void };
    };
  };
}

const params = new URLSearchParams(location.hash.slice(1));
history.replaceState(null, '', location.pathname);
const state = params.get('s');
const hint = (params.get('h') ?? '').slice(0, 320);
const selectAccount = params.get('a') === '1';
const clientId = import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined;

const root = document.getElementById('root')!;
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text = '') => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  e.textContent = text;
  return e;
};

const brand = el('h1', 'brand', 'Lemma');
brand.prepend(el('span', 'qed'));
const title = el('h2', '', 'Connect Google Drive');
const lede = el('p', 'lede', 'Lemma signs in to Google in this separate window, so Google’s sign-in code never runs next to your notes.');
const btn = el('button', 'btn', 'Continue with Google');
btn.type = 'button';
btn.disabled = true;
const msg = el('p', 'msg');
const card = el('div', 'card');
card.append(brand, title, lede, btn, msg);
root.append(card);

function send(m: Omit<OAuthMessage, 'state'>) {
  const bc = new BroadcastChannel(AUTH_CHANNEL);
  bc.postMessage({ ...m, state });
  bc.close();
}

function fail(text: string) {
  msg.textContent = text;
  msg.classList.add('error');
}

if (!isValidState(state) || !isValidClientId(clientId)) {
  lede.textContent = '';
  btn.remove();
  fail('This sign-in window was not opened by Lemma. Close it and use the button inside Lemma.');
} else {
  const s = document.createElement('script');
  s.src = 'https://accounts.google.com/gsi/client';
  s.async = true;
  s.onerror = () => fail('Could not reach Google. Check your internet connection, then close this window and try again.');
  s.onload = () => {
    const google = (window as unknown as { google?: Gis }).google;
    if (!google?.accounts?.oauth2) return fail('Google sign-in did not load. Close this window and try again.');
    const client = google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: DRIVE_SCOPE,
      include_granted_scopes: false,
      prompt: selectAccount ? 'select_account' : '',
      ...(hint && !selectAccount ? { login_hint: hint } : {}),
      callback: (r) => {
        if (r.error) {
          send({ error: r.error });
          return fail(r.error === 'access_denied' ? 'Access was not allowed. You can close this window.' : `Google said: ${r.error}`);
        }
        send({ access_token: r.access_token, expires_in: r.expires_in, scope: r.scope, token_type: r.token_type });
        title.textContent = 'Connected';
        lede.textContent = 'You can close this window.';
        btn.remove();
        setTimeout(() => window.close(), 150);
      },
      error_callback: (e) => {
        if (e.type === 'popup_closed') return fail('The Google window was closed. Press the button to try again.');
        if (e.type === 'popup_failed_to_open') return fail('Your browser blocked Google’s window. Allow pop-ups for this site and try again.');
        fail('Google sign-in failed. Try again.');
      },
    });
    btn.disabled = false;
    btn.addEventListener('click', () => {
      msg.textContent = '';
      msg.classList.remove('error');
      client.requestAccessToken();
    });
    btn.focus();
  };
  document.head.append(s);
}
