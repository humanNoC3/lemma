// Screens shown before the notebook opens: sign in, create vault, unlock, recover.

import type { Account } from '../app/prefs';
import { MIN_PASSPHRASE_LENGTH } from '../crypto/vault';
import { download, h, icon } from './dom';
import { passphraseStrength, toast } from './overlay';

const brand = () => h('h1', { class: 'brand' }, h('span', { class: 'qed', 'aria-hidden': 'true' }), 'Lemma');

const gate = (...children: (Node | null | false | undefined)[]) =>
  h('div', { class: 'gate paper' }, h('div', { class: 'gate-card' }, ...children));

function accountChip(a: Account) {
  const initial = (a.name || a.email || '?').trim().charAt(0).toUpperCase();
  return h('div', { class: 'account-chip' }, h('span', { class: 'avatar', 'aria-hidden': 'true' }, initial), h('span', { class: 'who' }, a.email || a.name));
}

function busy(btn: HTMLButtonElement, on: boolean, label: string) {
  btn.disabled = on;
  btn.replaceChildren(...(on ? [h('span', { class: 'spinner', 'aria-hidden': 'true' }), label] : [label]));
}

function passwordField(id: string, label: string, autocomplete: string) {
  const input = h('input', { class: 'input', id, type: 'password', autocomplete, required: true, spellcheck: 'false', autocapitalize: 'off' });
  return { input, field: h('div', { class: 'field' }, h('label', { for: id }, label), input) };
}

function strengthMeter(input: HTMLInputElement) {
  const bar = h('span');
  const meter = h('div', { class: 'meter', 'aria-hidden': 'true' }, bar);
  const tip = h('p', { class: 'hint', 'aria-live': 'polite' }, `At least ${MIN_PASSPHRASE_LENGTH} characters. Four or five random words are easy to remember and hard to guess.`);
  input.addEventListener('input', () => {
    const s = passphraseStrength(input.value);
    meter.dataset.level = String(s.level);
    bar.style.width = `${s.level * 25}%`;
    tip.textContent = s.tip || `At least ${MIN_PASSPHRASE_LENGTH} characters.`;
  });
  return h('div', { class: 'field' }, meter, tip);
}

export function configMissingScreen(): HTMLElement {
  return gate(
    brand(),
    h('h2', {}, 'Almost ready'),
    h('p', { class: 'lede' }, 'This copy of Lemma has no Google Client ID yet. Set VITE_GOOGLE_CLIENT_ID when building, as described in docs/SETUP.md, then deploy again.'),
  );
}

export function busyTabScreen(onUseHere: () => void): HTMLElement {
  return gate(
    brand(),
    h('h2', {}, 'Lemma is open in another tab'),
    h('p', { class: 'lede' }, 'To keep your notes consistent, Lemma runs in one tab at a time.'),
    h('div', { class: 'actions' }, h('button', { type: 'button', class: 'btn btn-primary', on: { click: onUseHere } }, 'Use Lemma in this tab')),
  );
}

export function welcomeScreen(o: {
  account: Account | null;
  onContinue: (selectAccount: boolean, signal: AbortSignal) => Promise<string | null>;
}): HTMLElement {
  const err = h('p', { class: 'error', role: 'alert' });
  const btn = h('button', { type: 'button', class: 'btn btn-primary btn-block google-btn' }, 'Continue with Google');
  let ctrl: AbortController | null = null;
  const cancel = h('button', { type: 'button', class: 'btn-link', on: { click: () => ctrl?.abort() } }, 'Cancel');
  const waiting = h(
    'p',
    { class: 'notice info', hidden: true, role: 'status' },
    'Finish signing in in the small Lemma window. Can’t see it? It may be behind this window. ',
    cancel,
  );
  btn.addEventListener('click', async () => {
    err.textContent = '';
    ctrl = new AbortController();
    const p = o.onContinue(!o.account, ctrl.signal);
    busy(btn, true, 'Waiting for Google…');
    waiting.hidden = false;
    const problem = await p;
    if (!btn.isConnected) return;
    waiting.hidden = true;
    busy(btn, false, 'Continue with Google');
    if (problem) err.textContent = problem;
  });
  const promise = (ic: string, text: string) => h('li', {}, icon(ic, 20), h('span', {}, text));
  return gate(
    brand(),
    h('p', { class: 'lede' }, 'A private notebook. Notes are encrypted on your device and kept in your own Google Drive.'),
    h(
      'ul',
      { class: 'promises' },
      promise('lock', 'Only you can read them. Not Google, not the people who host this page.'),
      promise('cloud', 'Saved to a hidden Lemma folder in your Drive. Lemma cannot see your other files.'),
      promise('write', 'Markdown, checklists and LaTeX math. Works offline.'),
    ),
    o.account && accountChip(o.account),
    h('div', { class: 'actions' }, btn, waiting, err),
    o.account &&
      h('p', { class: 'subtle' }, h('button', { type: 'button', class: 'btn-link', on: { click: () => o.onContinue(true, new AbortController().signal) } }, 'Use a different Google account')),
  );
}

export function setupScreen(o: { account: Account; onCreate: (pass: string) => Promise<string | null> }): HTMLElement {
  const p1 = passwordField('new-pass', 'Passphrase', 'new-password');
  const p2 = passwordField('new-pass-2', 'Type it again', 'new-password');
  const err = h('p', { class: 'error', role: 'alert' });
  const btn = h('button', { type: 'submit', class: 'btn btn-primary btn-block' }, 'Create my vault');
  const form = h(
    'form',
    {
      on: {
        submit: async (e) => {
          e.preventDefault();
          err.textContent = '';
          if (p1.input.value !== p2.input.value) {
            err.textContent = 'The two passphrases are different.';
            return p2.input.focus();
          }
          busy(btn, true, 'Creating vault…');
          const problem = await o.onCreate(p1.input.value);
          busy(btn, false, 'Create my vault');
          if (problem) err.textContent = problem;
        },
      },
    },
    p1.field,
    strengthMeter(p1.input),
    p2.field,
    h('p', { class: 'notice info' }, 'Lemma never sees or stores this passphrase. If you forget it, only your recovery key can open your notes.'),
    err,
    btn,
  );
  queueMicrotask(() => p1.input.focus());
  return gate(brand(), h('h2', {}, 'Choose a passphrase'), h('p', { class: 'lede' }, 'It encrypts every note before it leaves this device.'), accountChip(o.account), form);
}

/** Shows a new recovery key and requires the person to type its last 4 characters before continuing. */
export function recoveryKeyPanel(o: { recoveryKey: string; onDone: () => void; doneLabel?: string }): HTMLElement {
  const last = o.recoveryKey.slice(-4);
  const label = o.doneLabel ?? 'I saved it. Open my notes';
  const check = h('input', { class: 'input mono', id: 'rk-check', autocomplete: 'off', spellcheck: 'false', maxlength: '4', autocapitalize: 'characters' });
  const btn = h('button', { type: 'submit', class: 'btn btn-primary btn-block', disabled: true }, label);
  check.addEventListener('input', () => (btn.disabled = check.value.trim().toUpperCase() !== last));
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(o.recoveryKey);
      toast('Copied. Paste it somewhere safe, then clear your clipboard.');
    } catch {
      toast('Copy is blocked here. Write the key down instead.', { error: true });
    }
  };
  const save = () =>
    download(
      'lemma-recovery-key.txt',
      `Lemma recovery key\n\n${o.recoveryKey}\n\nUse this if you forget your passphrase. Anyone with this key and access to your Google account can read your notes.\nCreated ${new Date().toISOString()}\n`,
      'text/plain;charset=utf-8',
    );
  return h(
    'div',
    {},
    h('p', { class: 'lede' }, 'If you forget your passphrase, this key is the only way back into your notes. Nobody can reset it for you.'),
    h('div', { class: 'recovery-key', role: 'group', 'aria-label': `Recovery key ${o.recoveryKey}` }, ...o.recoveryKey.split('-').map((g) => h('span', {}, g))),
    h(
      'div',
      { class: 'row' },
      h('button', { type: 'button', class: 'btn', on: { click: copy } }, 'Copy'),
      h('button', { type: 'button', class: 'btn', on: { click: save } }, icon('download', 18), 'Download .txt'),
    ),
    h('p', { class: 'hint' }, 'Keep it offline: on paper, or in a password manager. Do not store it in Lemma itself.'),
    h(
      'form',
      { on: { submit: (e) => (e.preventDefault(), btn.disabled || o.onDone()) } },
      h('div', { class: 'field' }, h('label', { for: 'rk-check' }, 'To confirm, type the last 4 characters of the key'), check),
      btn,
    ),
  );
}

export function recoveryKeyScreen(o: { recoveryKey: string; onDone: () => void }): HTMLElement {
  return h(
    'div',
    { class: 'gate paper' },
    h('div', { class: 'gate-card wide' }, brand(), h('h2', {}, 'Save your recovery key'), recoveryKeyPanel(o)),
  );
}

export function unlockScreen(o: {
  account: Account;
  message?: string;
  onUnlock: (pass: string) => Promise<string | null>;
  onForgot: () => void;
  onSwitch: () => void;
}): HTMLElement {
  const p = passwordField('unlock-pass', 'Passphrase', 'current-password');
  const err = h('p', { class: 'error', role: 'alert' });
  const btn = h('button', { type: 'submit', class: 'btn btn-primary btn-block' }, 'Unlock');
  const form = h(
    'form',
    {
      on: {
        submit: async (e) => {
          e.preventDefault();
          err.textContent = '';
          const pending = o.onUnlock(p.input.value); // starts Google sign-in inside the click, if needed
          busy(btn, true, 'Unlocking…');
          const problem = await pending;
          if (!btn.isConnected) return;
          busy(btn, false, 'Unlock');
          if (problem) {
            err.textContent = problem;
            p.input.select();
          }
        },
      },
    },
    p.field,
    err,
    btn,
  );
  queueMicrotask(() => p.input.focus());
  return gate(
    brand(),
    o.message ? h('p', { class: 'notice info' }, o.message) : h('p', { class: 'lede' }, 'Your notes are locked.'),
    accountChip(o.account),
    form,
    h(
      'p',
      { class: 'subtle' },
      h('button', { type: 'button', class: 'btn-link', on: { click: o.onForgot } }, 'Forgot passphrase?'),
      ' ',
      h('span', { 'aria-hidden': 'true' }, ' or '),
      ' ',
      h('button', { type: 'button', class: 'btn-link', on: { click: o.onSwitch } }, 'use another account'),
    ),
  );
}

export function recoverScreen(o: {
  onRecover: (recoveryKey: string, newPass: string) => Promise<string | null>;
  onBack: () => void;
}): HTMLElement {
  const key = h('input', { class: 'input mono', id: 'rk', autocomplete: 'off', spellcheck: 'false', autocapitalize: 'characters', placeholder: 'XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX', required: true });
  const p1 = passwordField('rec-pass', 'New passphrase', 'new-password');
  const p2 = passwordField('rec-pass-2', 'Type it again', 'new-password');
  const err = h('p', { class: 'error', role: 'alert' });
  const btn = h('button', { type: 'submit', class: 'btn btn-primary btn-block' }, 'Set new passphrase');
  const form = h(
    'form',
    {
      on: {
        submit: async (e) => {
          e.preventDefault();
          err.textContent = '';
          if (p1.input.value !== p2.input.value) {
            err.textContent = 'The two passphrases are different.';
            return;
          }
          const pending = o.onRecover(key.value, p1.input.value);
          busy(btn, true, 'Working…');
          const problem = await pending;
          if (!btn.isConnected) return;
          busy(btn, false, 'Set new passphrase');
          if (problem) err.textContent = problem;
        },
      },
    },
    h('div', { class: 'field' }, h('label', { for: 'rk' }, 'Recovery key'), key),
    p1.field,
    strengthMeter(p1.input),
    p2.field,
    err,
    btn,
  );
  queueMicrotask(() => key.focus());
  return gate(
    brand(),
    h('h2', {}, 'Use your recovery key'),
    h('p', { class: 'lede' }, 'Enter the 32-character key you saved when you created your vault, then choose a new passphrase.'),
    form,
    h('p', { class: 'subtle' }, h('button', { type: 'button', class: 'btn-link', on: { click: o.onBack } }, 'Back to unlock')),
  );
}

export function vaultMissingScreen(o: {
  localNotes: number;
  onRestore: (pass: string) => Promise<string | null>;
  onStartFresh: () => void;
}): HTMLElement {
  const p = passwordField('restore-pass', 'Passphrase for this device’s copy', 'current-password');
  const err = h('p', { class: 'error', role: 'alert' });
  const btn = h('button', { type: 'submit', class: 'btn btn-primary btn-block' }, `Upload this device’s copy (${o.localNotes} notes)`);
  return gate(
    brand(),
    h('h2', {}, 'No vault in Google Drive'),
    h('p', { class: 'lede' }, 'Your encrypted notes are no longer in this Google account’s Lemma folder. They may have been erased from another device. This device still has a copy.'),
    o.localNotes > 0 &&
      h(
        'form',
        {
          on: {
            submit: async (e) => {
              e.preventDefault();
              busy(btn, true, 'Uploading…');
              const problem = await o.onRestore(p.input.value);
              if (!btn.isConnected) return;
              busy(btn, false, `Upload this device’s copy (${o.localNotes} notes)`);
              if (problem) err.textContent = problem;
            },
          },
        },
        p.field,
        err,
        btn,
      ),
    h('p', { class: 'subtle' }, h('button', { type: 'button', class: 'btn-link', on: { click: o.onStartFresh } }, 'Start a new, empty vault instead')),
  );
}

export function messageScreen(title: string, body: string, action?: { label: string; run: () => void }): HTMLElement {
  return gate(
    brand(),
    h('h2', {}, title),
    h('p', { class: 'lede' }, body),
    action && h('div', { class: 'actions' }, h('button', { type: 'button', class: 'btn btn-primary', on: { click: action.run } }, action.label)),
  );
}

export function loadingScreen(text: string): HTMLElement {
  return h('div', { class: 'gate paper', 'aria-busy': 'true' }, h('div', { class: 'row', role: 'status' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), text));
}
