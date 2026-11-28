// Runs on /auth/callback/ after Google redirects back. Hands the token to the app tab, then wipes it from the URL.
import '../../src/styles/callback.css';
import { OAUTH_KEYS, type OAuthMessage } from '../../src/google/auth';

const hash = new URLSearchParams(location.hash.slice(1));
const query = new URLSearchParams(location.search);
// Remove the token from the address bar and history before doing anything else.
history.replaceState(null, '', location.pathname);

const pick = (k: string) => hash.get(k) ?? query.get(k);
const msg: OAuthMessage = {
  state: pick('state') ?? '',
  access_token: pick('access_token'),
  expires_in: pick('expires_in'),
  scope: pick('scope'),
  token_type: pick('token_type'),
  error: pick('error'),
};

const out = document.getElementById('msg')!;

if (/^p\.[A-Za-z0-9_-]{20,64}$/.test(msg.state)) {
  const bc = new BroadcastChannel(OAUTH_KEYS.CHANNEL);
  bc.postMessage(msg);
  bc.close();
  out.textContent = msg.error ? 'Sign-in was cancelled. You can close this window.' : 'Signed in. You can close this window.';
  setTimeout(() => window.close(), 50);
} else if (/^r\.[A-Za-z0-9_-]{20,64}$/.test(msg.state)) {
  let expected: string | null = null;
  try {
    expected = sessionStorage.getItem(OAUTH_KEYS.REDIRECT_STATE_KEY);
    sessionStorage.removeItem(OAUTH_KEYS.REDIRECT_STATE_KEY);
    if (expected && expected === msg.state) sessionStorage.setItem(OAUTH_KEYS.REDIRECT_RESULT_KEY, JSON.stringify(msg));
  } catch {
    /* storage blocked */
  }
  location.replace('/');
} else {
  out.textContent = 'This sign-in link is not valid. Close this window and try again from Lemma.';
}
