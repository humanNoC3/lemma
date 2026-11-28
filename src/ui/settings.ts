// Settings dialog.

import { AUTO_LOCK_CHOICES, loadPrefs, savePrefs, type Prefs } from '../app/prefs';
import type { Session } from '../app/session';
import { h, icon } from './dom';
import { modal } from './overlay';

export interface SettingsActions {
  changePassphrase: () => Promise<void>;
  newRecoveryKey: () => Promise<void>;
  exportMarkdown: () => Promise<void>;
  exportBackup: () => Promise<void>;
  importFiles: () => Promise<void>;
  signOut: () => Promise<void>;
  eraseAll: () => Promise<void>;
}

function select<T extends string | number>(id: string, value: T, options: [T, string][], onChange: (v: T) => void) {
  const el = h('select', { id });
  for (const [v, label] of options) {
    const o = h('option', { value: String(v) }, label);
    if (v === value) o.selected = true;
    el.appendChild(o);
  }
  el.addEventListener('change', () => onChange((typeof value === 'number' ? Number(el.value) : el.value) as T));
  return el;
}

export function openSettings(s: Session, a: SettingsActions): Promise<void> {
  const update = (patch: Partial<Prefs>) => {
    const p = { ...loadPrefs(), ...patch };
    savePrefs(p);
    s.setAutoLock(p.autoLockMin);
  };
  const prefs = loadPrefs();
  return modal<void>(
    'Settings',
    (close) => {
      const run = (fn: () => Promise<void>) => () => {
        close();
        void fn();
      };
      return h(
        'div',
        {},
        h(
          'section',
          {},
          h('h3', {}, 'Look'),
          h('div', { class: 'setting' }, h('label', { for: 'set-theme' }, 'Theme'), select('set-theme', prefs.theme, [['system', 'Match my device'], ['light', 'Light (paper)'], ['dark', 'Dark (chalkboard)']], (theme) => update({ theme }))),
          h('div', { class: 'setting' }, h('label', { for: 'set-paper' }, 'Writing surface'), select('set-paper', prefs.paper, [['grid', 'Graph paper'], ['plain', 'Plain']], (paper) => update({ paper }))),
        ),
        h(
          'section',
          {},
          h('h3', {}, 'Security'),
          h(
            'div',
            { class: 'setting' },
            h('label', { for: 'set-lock' }, 'Lock after no activity for'),
            select('set-lock', prefs.autoLockMin, AUTO_LOCK_CHOICES.map((m) => [m, m === 1 ? '1 minute' : `${m} minutes`] as [number, string]), (autoLockMin) => update({ autoLockMin })),
          ),
          h(
            'div',
            { class: 'row' },
            h('button', { type: 'button', class: 'btn', on: { click: run(a.changePassphrase) } }, 'Change passphrase'),
            h('button', { type: 'button', class: 'btn', on: { click: run(a.newRecoveryKey) } }, 'Make a new recovery key'),
          ),
        ),
        h(
          'section',
          {},
          h('h3', {}, 'Your notes'),
          h(
            'div',
            { class: 'row' },
            h('button', { type: 'button', class: 'btn', on: { click: run(a.exportBackup) } }, icon('download', 18), 'Encrypted backup'),
            h('button', { type: 'button', class: 'btn', on: { click: run(a.exportMarkdown) } }, icon('download', 18), 'Markdown (.zip)'),
            h('button', { type: 'button', class: 'btn', on: { click: run(a.importFiles) } }, icon('upload', 18), 'Import'),
          ),
          h('p', { class: 'hint' }, 'The encrypted backup opens only with your passphrase. The Markdown export is plain text: anyone with the file can read it. Import accepts .md files and Lemma backups.'),
        ),
        h(
          'section',
          {},
          h('h3', {}, 'Google account'),
          h('p', { class: 'hint' }, `Signed in as ${s.account.email || s.account.name}.`),
          h(
            'div',
            { class: 'row' },
            h('button', { type: 'button', class: 'btn', on: { click: run(a.signOut) } }, 'Sign out on this device'),
            h('button', { type: 'button', class: 'btn btn-danger', on: { click: run(a.eraseAll) } }, 'Erase everything'),
          ),
          h('p', { class: 'hint' }, 'Signing out removes the encrypted copy from this device. Your notes stay in Google Drive.'),
        ),
        h(
          'section',
          {},
          h('h3', {}, 'How your notes are protected'),
          h(
            'ul',
            { class: 'facts' },
            h('li', {}, 'Each note is encrypted on this device with AES-256-GCM before it is saved or uploaded.'),
            h('li', {}, 'Your passphrase is stretched with PBKDF2-SHA256 (600,000 rounds). It never leaves this device.'),
            h('li', {}, 'Google Drive only receives encrypted files, in a hidden folder only Lemma can open.'),
            h('li', {}, 'There is no Lemma server and no tracking. The page loads no outside scripts, fonts or images.'),
            h('li', {}, 'Lemma locks itself after inactivity and forgets the key and the decrypted notes.'),
          ),
        ),
      );
    },
    undefined,
    { wide: true },
  );
}
