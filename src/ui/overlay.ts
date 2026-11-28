// Toasts, confirm dialogs, passphrase prompts, popup menus.

import { h, icon, iconButton } from './dom';

let toastHost: HTMLElement | null = null;

export function toast(message: string, opts: { action?: { label: string; run: () => void }; error?: boolean; ms?: number } = {}) {
  if (!toastHost || !toastHost.isConnected) {
    toastHost = h('div', { class: 'toasts', role: 'status', 'aria-live': 'polite' });
    document.body.appendChild(toastHost);
  }
  const el = h(
    'div',
    { class: `toast${opts.error ? ' error' : ''}` },
    h('span', { class: 'msg' }, message),
    opts.action &&
      h('button', {
        type: 'button',
        on: {
          click: () => {
            el.remove();
            opts.action!.run();
          },
        },
      }, opts.action.label),
  );
  toastHost.appendChild(el);
  setTimeout(() => el.remove(), opts.ms ?? (opts.action ? 7000 : 3500));
}

/** Modal built on <dialog>. Resolves with the value passed to close(). */
export function modal<T>(title: string, build: (close: (v: T) => void) => Node, fallback: T, opts: { wide?: boolean } = {}): Promise<T> {
  return new Promise((resolve) => {
    let result = fallback;
    const close = (v: T) => {
      result = v;
      dlg.close();
    };
    const dlg = h(
      'dialog',
      { 'aria-label': title },
      h('div', { class: 'dlg-head' }, h('h2', {}, title), iconButton('close', 'Close', () => close(fallback))),
      h('div', { class: 'dlg-body' }, build(close)),
    );
    if (opts.wide) dlg.style.width = 'min(640px, calc(100% - 32px))';
    dlg.addEventListener('close', () => {
      dlg.remove();
      resolve(result);
    });
    document.body.appendChild(dlg);
    dlg.showModal();
  });
}

export function confirmDialog(o: {
  title: string;
  body: string;
  confirm: string;
  danger?: boolean;
  /** Person must type this word to enable the button. */
  typeToConfirm?: string;
}): Promise<boolean> {
  return modal<boolean>(o.title, (close) => {
    const btn = h('button', { type: 'submit', class: `btn ${o.danger ? 'btn-danger solid' : 'btn-primary'}` }, o.confirm);
    const input = o.typeToConfirm
      ? h('input', { class: 'input', 'aria-label': `Type ${o.typeToConfirm} to confirm`, autocomplete: 'off', spellcheck: 'false' })
      : null;
    if (input) {
      btn.disabled = true;
      input.addEventListener('input', () => (btn.disabled = input.value.trim().toLowerCase() !== o.typeToConfirm));
    }
    const form = h(
      'form',
      { on: { submit: (e) => (e.preventDefault(), close(true)) } },
      h('p', { class: 'lede' }, o.body),
      input && h('div', { class: 'field' }, h('label', {}, `Type “${o.typeToConfirm}” to confirm`), input),
      h('div', { class: 'dlg-actions' }, h('button', { type: 'button', class: 'btn', on: { click: () => close(false) } }, 'Cancel'), btn),
    );
    queueMicrotask(() => (input ?? btn).focus());
    return form;
  }, false);
}

/** Ask for a passphrase; `check` runs while the dialog stays open and returns an error message or null. */
export function passphraseDialog(o: { title: string; body: string; confirm: string; check: (p: string) => Promise<string | null> }): Promise<string | null> {
  return modal<string | null>(o.title, (close) => {
    const input = h('input', { class: 'input', type: 'password', autocomplete: 'current-password', id: 'pp-dlg', required: true });
    const err = h('p', { class: 'error', role: 'alert' });
    const btn = h('button', { type: 'submit', class: 'btn btn-primary' }, o.confirm);
    const form = h(
      'form',
      {
        on: {
          submit: async (e) => {
            e.preventDefault();
            btn.disabled = true;
            err.textContent = '';
            const problem = await o.check(input.value);
            btn.disabled = false;
            if (problem) {
              err.textContent = problem;
              input.select();
            } else close(input.value);
          },
        },
      },
      h('p', { class: 'lede' }, o.body),
      h('div', { class: 'field' }, h('label', { for: 'pp-dlg' }, 'Passphrase'), input, err),
      h('div', { class: 'dlg-actions' }, h('button', { type: 'button', class: 'btn', on: { click: () => close(null) } }, 'Cancel'), btn),
    );
    queueMicrotask(() => input.focus());
    return form;
  }, null);
}

export interface MenuItem {
  label: string;
  icon?: string;
  danger?: boolean;
  run: () => void;
}

export function openMenu(anchor: HTMLElement, items: MenuItem[]) {
  const menu = h('div', { class: 'menu', role: 'menu' });
  const close = () => {
    menu.remove();
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('keydown', onKey, true);
    anchor.focus();
  };
  const outside = (e: Event) => {
    if (!menu.contains(e.target as Node)) close();
  };
  const onKey = (e: KeyboardEvent) => {
    const buttons = [...menu.querySelectorAll('button')];
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      buttons[(i + 1) % buttons.length]?.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      buttons[(i - 1 + buttons.length) % buttons.length]?.focus();
    }
  };
  for (const it of items) {
    menu.appendChild(
      h('button', { type: 'button', role: 'menuitem', class: it.danger ? 'danger' : '', on: { click: () => (close(), it.run()) } }, it.icon ? icon(it.icon, 18) : null, it.label),
    );
  }
  document.body.appendChild(menu);
  const r = anchor.getBoundingClientRect();
  const w = menu.offsetWidth;
  menu.style.top = `${Math.min(r.bottom + 6, innerHeight - menu.offsetHeight - 8)}px`;
  menu.style.left = `${Math.max(8, Math.min(r.right - w, innerWidth - w - 8))}px`;
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('keydown', onKey, true);
  menu.querySelector('button')?.focus();
}

/** 0–4 strength level with a short tip. Length is the main lever; patterns lower it. */
export function passphraseStrength(p: string): { level: number; tip: string } {
  if (!p) return { level: 0, tip: '' };
  const len = [...p].length;
  let pool = 0;
  if (/[a-z]/.test(p)) pool += 26;
  if (/[A-Z]/.test(p)) pool += 26;
  if (/[0-9]/.test(p)) pool += 10;
  if (/[^A-Za-z0-9]/.test(p)) pool += 20;
  let bits = len * Math.log2(Math.max(pool, 2));
  if (/(.)\1{2,}/.test(p)) bits -= 15;
  if (/^(password|passw0rd|qwerty|123456|letmein|iloveyou|admin|welcome|abc123)/i.test(p)) bits = Math.min(bits, 20);
  if (len < 12) return { level: 1, tip: 'Too short. Use at least 12 characters.' };
  if (bits < 60) return { level: 2, tip: 'Okay. Add another word to make it stronger.' };
  if (bits < 85) return { level: 3, tip: 'Good.' };
  return { level: 4, tip: 'Strong.' };
}
