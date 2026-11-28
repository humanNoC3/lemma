// The notes workspace: rail (search, filters, list, sync status) + editor pane.

import type { Mode, Prefs } from '../app/prefs';
import { loadPrefs, savePrefs } from '../app/prefs';
import type { Session, SyncStatus } from '../app/session';
import { renderMarkdown } from '../render/markdown';
import { toggleTask } from '../render/tasks';
import { LIMITS, type Note } from '../types';
import { cleanTag, noteToMarkdown, safeFileName } from '../util/exporters';
import { clear, download, formatDate, h, icon, iconButton, replace } from './dom';
import { confirmDialog, modal, openMenu, toast } from './overlay';

type Filter = { kind: 'all' } | { kind: 'pinned' } | { kind: 'trash' } | { kind: 'tag'; tag: string };

export interface WorkspaceActions {
  lock: () => void;
  connect: () => void;
  openSettings: () => void;
}

const excerpt = (body: string) =>
  body
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\$\$[\s\S]*?\$\$/g, ' [math] ')
    .replace(/[#>*_`~[\]()|-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);

const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const MOD = isMac ? '⌘' : 'Ctrl';

export class Workspace {
  readonly root: HTMLElement;
  private filter: Filter = { kind: 'all' };
  private query = '';
  private selected: string | null = null;
  private prefs: Prefs = loadPrefs();
  private focus = false;

  // rail
  private searchInput!: HTMLInputElement;
  private filtersEl!: HTMLElement;
  private listEl!: HTMLElement;
  private statusEl!: HTMLElement;
  // pane
  private paneEl!: HTMLElement;
  private titleInput!: HTMLInputElement;
  private tagsEl!: HTMLElement;
  private tagInput!: HTMLInputElement;
  private source!: HTMLTextAreaElement;
  private preview!: HTMLElement;
  private surfaces!: HTMLElement;
  private modeButtons = new Map<Mode, HTMLButtonElement>();
  private pinBtn!: HTMLButtonElement;
  private savedEl!: HTMLElement;
  private trashBanner!: HTMLElement;
  private docEl!: HTMLElement;
  private emptyEl!: HTMLElement;
  private previewTimer: ReturnType<typeof setTimeout> | null = null;
  private offs: (() => void)[] = [];

  constructor(
    private readonly s: Session,
    private readonly actions: WorkspaceActions,
  ) {
    this.root = h('div', { class: 'app', 'data-view': 'list' });
    this.build();
    this.offs.push(
      s.on('notes', (ids) => this.onRemoteNotes(ids)),
      s.on('status', (st) => this.renderStatus(st)),
    );
    const onKey = (e: KeyboardEvent) => this.onKey(e);
    document.addEventListener('keydown', onKey);
    this.offs.push(() => document.removeEventListener('keydown', onKey));
    this.renderFilters();
    this.renderList();
    this.renderStatus(s.status);
    const first = this.visibleNotes()[0];
    if (first && matchMedia('(min-width: 761px)').matches) this.open(first.id, false);
    else this.showEmpty();
  }

  destroy() {
    for (const off of this.offs) off();
    this.offs = [];
    if (this.previewTimer) clearTimeout(this.previewTimer);
    clear(this.preview);
    this.source.value = '';
    this.titleInput.value = '';
    this.root.remove();
  }

  // ---------- build ----------

  private build() {
    this.searchInput = h('input', {
      class: 'input',
      type: 'search',
      placeholder: 'Search notes',
      'aria-label': 'Search notes',
      autocomplete: 'off',
      spellcheck: 'false',
      on: {
        input: () => {
          this.query = this.searchInput.value;
          this.renderList();
        },
        keydown: (e) => {
          if (e.key === 'Enter') {
            const first = this.visibleNotes()[0];
            if (first) this.open(first.id, true);
          } else if (e.key === 'Escape') {
            this.searchInput.value = '';
            this.query = '';
            this.renderList();
          }
        },
      },
    });
    this.filtersEl = h('div', { class: 'filters', role: 'group', 'aria-label': 'Show' });
    this.listEl = h('ul', { class: 'note-list', 'aria-label': 'Notes' });
    this.statusEl = h('div', { class: 'sync-status' });

    const rail = h(
      'nav',
      { class: 'rail', 'aria-label': 'Notes' },
      h(
        'div',
        { class: 'rail-head' },
        h('div', { class: 'brand' }, h('span', { class: 'qed', 'aria-hidden': 'true' }, '∎'), 'Lemma'),
        h(
          'div',
          { class: 'row' },
          iconButton('help', 'Shortcuts and formatting', () => this.showHelp()),
          iconButton('gear', 'Settings', () => this.actions.openSettings()),
        ),
      ),
      h(
        'div',
        { class: 'rail-tools' },
        h('div', { class: 'search' }, icon('search', 18), this.searchInput, h('kbd', {}, `${MOD} K`)),
        h('button', { type: 'button', class: 'btn btn-primary btn-block', on: { click: () => this.newNote() } }, icon('plus', 18), 'New note'),
      ),
      this.filtersEl,
      this.listEl,
      h('div', { class: 'rail-foot' }, this.statusEl, iconButton('lock', `Lock now (${isMac ? '⌥' : 'Alt'} L)`, () => this.actions.lock())),
    );

    // ---- editor pane ----
    this.titleInput = h('input', {
      class: 'title-input',
      placeholder: 'Untitled',
      'aria-label': 'Title',
      maxlength: String(LIMITS.titleChars),
      spellcheck: 'true',
      enterkeyhint: 'next',
      on: {
        input: () => this.selected && this.s.update(this.selected, { title: this.titleInput.value }),
        keydown: (e) => {
          if (e.key === 'Enter' || (e.key === 'ArrowDown' && this.titleInput.selectionStart === this.titleInput.value.length)) {
            e.preventDefault();
            this.focusBody();
          }
        },
      },
    });
    this.tagInput = h('input', {
      class: 'tag-input',
      placeholder: 'Add tag',
      'aria-label': 'Add tag',
      maxlength: String(LIMITS.tagChars),
      autocomplete: 'off',
      enterkeyhint: 'done',
      on: {
        keydown: (e) => {
          if (e.key === 'Enter' || e.key === ',') {
            e.preventDefault();
            this.addTag(this.tagInput.value);
          } else if (e.key === 'Backspace' && !this.tagInput.value) {
            const n = this.current();
            if (n?.tags.length) this.setTags(n.tags.slice(0, -1));
          }
        },
        blur: () => this.tagInput.value.trim() && this.addTag(this.tagInput.value),
      },
    });
    this.tagsEl = h('div', { class: 'tags-edit' });
    this.source = h('textarea', {
      class: 'source paper',
      'aria-label': 'Note text (Markdown and LaTeX)',
      placeholder: 'Write here. Markdown works, and so does math: $e^{i\\pi}+1=0$',
      spellcheck: 'true',
      on: {
        input: () => {
          if (!this.selected) return;
          this.s.update(this.selected, { body: this.source.value });
          this.schedulePreview();
        },
      },
    });
    this.source.maxLength = LIMITS.bodyChars;
    this.preview = h('div', { class: 'preview paper', 'aria-label': 'Preview', tabindex: '0' });
    this.preview.addEventListener('click', (e) => this.onPreviewClick(e));
    this.surfaces = h('div', { class: 'surfaces', 'data-mode': this.prefs.mode }, this.source, this.preview);

    const modes: [Mode, string, string][] = [
      ['write', 'write', 'Write'],
      ['split', 'split', 'Split'],
      ['read', 'read', 'Read'],
    ];
    const seg = h('div', { class: 'segmented', role: 'group', 'aria-label': 'View' });
    for (const [m, ic, label] of modes) {
      const b = h('button', { type: 'button', class: `mode-${m}`, 'aria-pressed': String(this.prefs.mode === m), title: `${label} (${MOD} E)`, on: { click: () => this.setMode(m) } }, icon(ic, 16), label);
      this.modeButtons.set(m, b);
      seg.appendChild(b);
    }
    this.pinBtn = iconButton('pin', 'Pin', () => this.togglePin(), { 'aria-pressed': 'false' });
    this.savedEl = h('span', { class: 'saved', 'aria-live': 'polite' });
    const moreBtn: HTMLButtonElement = iconButton('more', 'More actions', () => this.openMore(moreBtn));
    const toolbar = h(
      'div',
      { class: 'toolbar' },
      iconButton('back', 'Back to notes', () => this.setView('list'), { class: 'back-btn' }),
      seg,
      h('span', { class: 'spacer' }),
      this.savedEl,
      this.pinBtn,
      iconButton('focus', `Focus mode (${MOD} .)`, () => this.toggleFocus()),
      moreBtn,
    );
    this.trashBanner = h('div', { class: 'trash-banner', hidden: true });
    this.docEl = h(
      'div',
      { class: 'doc' },
      this.trashBanner,
      h('div', { class: 'doc-head' }, this.titleInput, this.tagsEl),
      this.surfaces,
    );
    this.emptyEl = h('div', { class: 'empty-pane' });
    this.paneEl = h('main', { class: 'pane' }, toolbar, this.docEl, this.emptyEl);
    this.root.append(rail, this.paneEl);
  }

  // ---------- list ----------

  private visibleNotes(): Note[] {
    const q = this.query.trim().toLowerCase();
    const terms = q ? q.split(/\s+/) : [];
    const f = this.filter;
    const list = [...this.s.notes.values()].filter((n) => {
      if (f.kind === 'trash' ? n.deletedAt === null : n.deletedAt !== null) return false;
      if (f.kind === 'pinned' && !n.pinned) return false;
      if (f.kind === 'tag' && !n.tags.includes(f.tag)) return false;
      if (terms.length) {
        const hay = `${n.title}\n${n.tags.join(' ')}\n${n.body}`.toLowerCase();
        return terms.every((t) => hay.includes(t.replace(/^#/, '')));
      }
      return true;
    });
    const score = (n: Note) => (terms.length && terms.every((t) => n.title.toLowerCase().includes(t)) ? 1 : 0);
    return list.sort(
      (a, b) =>
        score(b) - score(a) ||
        (f.kind !== 'trash' ? Number(b.pinned) - Number(a.pinned) : 0) ||
        (f.kind === 'trash' ? (b.deletedAt ?? 0) - (a.deletedAt ?? 0) : b.updatedAt - a.updatedAt),
    );
  }

  private renderFilters() {
    const live = [...this.s.notes.values()].filter((n) => n.deletedAt === null);
    const trashed = this.s.notes.size - live.length;
    const tagCounts = new Map<string, number>();
    for (const n of live) for (const t of n.tags) tagCounts.set(t, (tagCounts.get(t) ?? 0) + 1);
    const pinned = live.filter((n) => n.pinned).length;
    if (this.filter.kind === 'tag' && !tagCounts.has(this.filter.tag)) this.filter = { kind: 'all' };
    if (this.filter.kind === 'trash' && !trashed) this.filter = { kind: 'all' };
    const same = (f: Filter) => JSON.stringify(f) === JSON.stringify(this.filter);
    const chip = (f: Filter, label: string, count: number) =>
      h('button', { type: 'button', class: 'chip', 'aria-pressed': String(same(f)), on: { click: () => this.setFilter(f) } }, label, h('span', { class: 'count' }, count));
    replace(
      this.filtersEl,
      chip({ kind: 'all' }, 'All', live.length),
      pinned ? chip({ kind: 'pinned' }, 'Pinned', pinned) : null,
      ...[...tagCounts.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([t, c]) => chip({ kind: 'tag', tag: t }, `#${t}`, c)),
      trashed ? chip({ kind: 'trash' }, 'Trash', trashed) : null,
    );
  }

  private setFilter(f: Filter) {
    this.filter = f;
    this.renderFilters();
    this.renderList();
  }

  private renderList() {
    const notes = this.visibleNotes();
    if (!notes.length) {
      const msg =
        this.query.trim()
          ? `No notes match “${this.query.trim()}”.`
          : this.filter.kind === 'trash'
            ? 'Trash is empty.'
            : 'No notes yet. Press “New note” to write your first one.';
      replace(this.listEl, h('li', { class: 'empty-list' }, msg));
      return;
    }
    replace(
      this.listEl,
      ...notes.map((n) =>
        h(
          'li',
          {},
          h(
            'button',
            {
              type: 'button',
              class: `note-item${n.pinned ? ' pinned' : ''}`,
              'aria-current': String(n.id === this.selected),
              dataset: { id: n.id },
              on: { click: () => this.open(n.id, true) },
            },
            h('span', { class: 't' }, h('span', {}, n.title.trim() || 'Untitled')),
            h('span', { class: 'x' }, excerpt(n.body) || 'Empty note'),
            h(
              'span',
              { class: 'm' },
              h('span', { class: 'tags' }, n.tags.map((t) => `#${t}`).join(' ')),
              h('span', {}, formatDate(this.filter.kind === 'trash' ? (n.deletedAt ?? n.updatedAt) : n.updatedAt)),
            ),
          ),
        ),
      ),
    );
  }

  private markCurrent() {
    for (const b of this.listEl.querySelectorAll<HTMLButtonElement>('.note-item')) {
      b.setAttribute('aria-current', String(b.dataset.id === this.selected));
    }
  }

  // ---------- editor ----------

  private current(): Note | null {
    return this.selected ? (this.s.notes.get(this.selected) ?? null) : null;
  }

  private showEmpty() {
    this.selected = null;
    this.docEl.hidden = true;
    this.emptyEl.hidden = false;
    this.pinBtn.hidden = true;
    replace(
      this.emptyEl,
      h(
        'div',
        {},
        h('span', { class: 'qed', 'aria-hidden': 'true' }, '∎'),
        h('p', {}, this.s.notes.size ? 'Pick a note, or start a new one.' : 'Your notebook is empty.'),
        h('button', { type: 'button', class: 'btn btn-primary', on: { click: () => this.newNote() } }, icon('plus', 18), 'New note'),
      ),
    );
    this.markCurrent();
  }

  open(id: string, focusEditor: boolean) {
    const n = this.s.notes.get(id);
    if (!n) return this.showEmpty();
    this.selected = id;
    this.docEl.hidden = false;
    this.emptyEl.hidden = true;
    this.pinBtn.hidden = false;
    this.titleInput.value = n.title;
    this.source.value = n.body;
    this.source.scrollTop = 0;
    this.preview.scrollTop = 0;
    this.renderTags(n);
    this.renderPreview();
    this.renderNoteState(n);
    this.markCurrent();
    this.setView('note');
    if (focusEditor && matchMedia('(min-width: 761px)').matches) {
      if (!n.title && !n.body) this.titleInput.focus();
      else if (this.prefs.mode !== 'read') this.source.focus();
    }
  }

  private renderNoteState(n: Note) {
    const trashed = n.deletedAt !== null;
    this.pinBtn.setAttribute('aria-pressed', String(n.pinned));
    this.pinBtn.setAttribute('aria-label', n.pinned ? 'Unpin' : 'Pin');
    this.pinBtn.title = n.pinned ? 'Unpin' : 'Pin';
    this.pinBtn.disabled = trashed;
    this.titleInput.readOnly = trashed;
    this.source.readOnly = trashed;
    this.tagInput.disabled = trashed;
    this.trashBanner.hidden = !trashed;
    if (trashed) {
      const days = Math.max(0, 30 - Math.floor((Date.now() - n.deletedAt!) / 86_400_000));
      replace(
        this.trashBanner,
        h('span', {}, `In Trash. Deleted for good in ${days} day${days === 1 ? '' : 's'}.`),
        h('button', { type: 'button', class: 'btn', on: { click: () => this.restore(n.id) } }, icon('restore', 18), 'Restore'),
        h('button', { type: 'button', class: 'btn btn-danger', on: { click: () => this.purge(n.id) } }, 'Delete forever'),
      );
    }
    this.savedEl.textContent = `Edited ${formatDate(n.updatedAt)}`;
  }

  private focusBody() {
    if (this.prefs.mode === 'read') this.setMode('split');
    this.source.focus();
    this.source.setSelectionRange(0, 0);
  }

  private renderTags(n: Note) {
    replace(
      this.tagsEl,
      ...n.tags.map((t) =>
        h('span', { class: 'tag' }, `#${t}`, h('button', { type: 'button', 'aria-label': `Remove tag ${t}`, title: 'Remove tag', on: { click: () => this.setTags(n.tags.filter((x) => x !== t)) } }, icon('close', 14))),
      ),
      this.tagInput,
    );
  }

  private addTag(raw: string) {
    const n = this.current();
    this.tagInput.value = '';
    if (!n) return;
    const t = cleanTag(raw);
    if (!t || n.tags.includes(t)) return;
    if (n.tags.length >= LIMITS.tags) return toast(`A note can have up to ${LIMITS.tags} tags.`);
    this.setTags([...n.tags, t]);
  }

  private setTags(tags: string[]) {
    if (!this.selected) return;
    this.s.update(this.selected, { tags }, { delay: 0 });
    const n = this.current()!;
    this.renderTags(n);
    this.tagInput.focus();
    this.renderFilters();
    this.renderList();
  }

  private schedulePreview() {
    if (this.previewTimer) clearTimeout(this.previewTimer);
    this.previewTimer = setTimeout(() => {
      this.renderPreview();
      this.renderList();
    }, 160);
  }

  private renderPreview() {
    if (this.prefs.mode === 'write') {
      clear(this.preview);
      return;
    }
    const n = this.current();
    // Sanitized by DOMPurify inside renderMarkdown, returned as TrustedHTML.
    const article = h('article', { class: 'prose' });
    article.innerHTML = renderMarkdown(n?.body ?? '');
    replace(this.preview, article);
  }

  private onPreviewClick(e: MouseEvent) {
    const box = (e.target as HTMLElement).closest('input.lm-task') as HTMLInputElement | null;
    const n = this.current();
    if (!box || !n) return;
    if (n.deletedAt !== null) {
      e.preventDefault();
      return;
    }
    const boxes = [...this.preview.querySelectorAll('input.lm-task')];
    const next = toggleTask(n.body, boxes.indexOf(box), boxes.length);
    if (next === null) {
      e.preventDefault();
      toast('This checkbox can only be changed in Write mode.');
      return;
    }
    this.s.update(n.id, { body: next }, { delay: 0 });
    const { selectionStart, selectionEnd } = this.source;
    this.source.value = next;
    this.source.setSelectionRange(selectionStart, selectionEnd);
  }

  private setMode(m: Mode) {
    this.prefs = { ...loadPrefs(), mode: m };
    savePrefs(this.prefs);
    this.surfaces.dataset.mode = m;
    for (const [k, b] of this.modeButtons) b.setAttribute('aria-pressed', String(k === m));
    this.renderPreview();
    if (m === 'read') this.preview.focus();
    else this.source.focus();
  }

  private cycleMode() {
    const order: Mode[] = matchMedia('(max-width: 760px)').matches ? ['write', 'read'] : ['write', 'split', 'read'];
    const i = order.indexOf(this.prefs.mode);
    this.setMode(order[(i + 1) % order.length] ?? 'write');
  }

  private setView(v: 'list' | 'note') {
    this.root.dataset.view = v;
    if (v === 'list') this.renderList();
  }

  private toggleFocus(on = !this.focus) {
    this.focus = on;
    this.root.dataset.focus = String(on);
    if (on && this.selected) this.source.focus();
    if (on) toast('Focus mode. Press Esc to leave.');
  }

  private togglePin() {
    const n = this.current();
    if (!n || n.deletedAt !== null) return;
    this.s.update(n.id, { pinned: !n.pinned }, { delay: 0, touch: false });
    this.renderNoteState(this.current()!);
    this.renderFilters();
    this.renderList();
  }

  newNote() {
    if (this.filter.kind === 'trash') this.filter = { kind: 'all' };
    const tags = this.filter.kind === 'tag' ? [this.filter.tag] : [];
    const n = this.s.create({ tags, pinned: this.filter.kind === 'pinned' });
    this.searchInput.value = '';
    this.query = '';
    this.renderFilters();
    this.renderList();
    this.open(n.id, true);
    this.titleInput.focus();
  }

  private trash(id: string) {
    this.s.trash(id);
    this.afterRemove(id);
    toast('Moved to Trash.', { action: { label: 'Undo', run: () => this.restore(id) } });
  }

  private restore(id: string) {
    this.s.restore(id);
    this.renderFilters();
    this.renderList();
    if (this.selected === id || this.filter.kind !== 'trash') this.open(id, false);
    toast('Restored.');
  }

  private async purge(id: string) {
    const n = this.s.notes.get(id);
    const ok = await confirmDialog({
      title: 'Delete forever?',
      body: `“${n?.title || 'Untitled'}” will be removed from this device and from Google Drive. This cannot be undone.`,
      confirm: 'Delete forever',
      danger: true,
    });
    if (!ok) return;
    await this.s.purge(id);
    this.afterRemove(id);
    toast('Deleted forever.');
  }

  private afterRemove(id: string) {
    const list = this.visibleNotes();
    this.renderFilters();
    this.renderList();
    if (this.selected === id) {
      const next = this.visibleNotes().find((n) => n.id !== id) ?? list.find((n) => n.id !== id);
      if (next && matchMedia('(min-width: 761px)').matches) this.open(next.id, false);
      else {
        this.showEmpty();
        this.setView('list');
      }
    }
  }

  private openMore(anchor: HTMLButtonElement) {
    const n = this.current();
    if (!n) return;
    const trashed = n.deletedAt !== null;
    openMenu(anchor, [
      { label: 'Download as Markdown', icon: 'download', run: () => this.exportOne(n.id) },
      ...(trashed
        ? [
            { label: 'Restore', icon: 'restore', run: () => this.restore(n.id) },
            { label: 'Delete forever', icon: 'trash', danger: true, run: () => void this.purge(n.id) },
          ]
        : [{ label: 'Move to Trash', icon: 'trash', danger: true, run: () => this.trash(n.id) }]),
    ]);
  }

  private exportOne(id: string) {
    const n = this.s.notes.get(id);
    if (!n) return;
    download(safeFileName(n.title, new Set()), noteToMarkdown(n), 'text/markdown;charset=utf-8');
    toast('Downloaded. That file is not encrypted.');
  }

  // ---------- sync events ----------

  private onRemoteNotes(ids: string[] | null) {
    this.renderFilters();
    this.renderList();
    const sel = this.selected;
    if (!sel) return;
    if (ids !== null && !ids.includes(sel)) return;
    const n = this.s.notes.get(sel);
    if (!n) {
      toast('This note was deleted on another device.');
      return this.showEmpty();
    }
    if (this.s.hasPendingEdits(sel)) return;
    if (this.titleInput.value !== n.title && document.activeElement !== this.titleInput) this.titleInput.value = n.title;
    if (this.source.value !== n.body) {
      const { selectionStart, selectionEnd, scrollTop } = this.source;
      this.source.value = n.body;
      this.source.setSelectionRange(Math.min(selectionStart, n.body.length), Math.min(selectionEnd, n.body.length));
      this.source.scrollTop = scrollTop;
      this.renderPreview();
    }
    this.renderTags(n);
    this.renderNoteState(n);
  }

  private renderStatus(st: SyncStatus) {
    const map: Record<SyncStatus['state'], [string, string]> = {
      saving: ['cloud', 'Saving…'],
      syncing: ['cloud', 'Syncing…'],
      synced: ['check', 'Synced to Google Drive'],
      local: ['cloud', 'Saved on this device'],
      'needs-connect': ['cloudOff', 'Connect Google to sync'],
      offline: ['cloudOff', 'Offline. Saved on this device'],
      error: ['cloudOff', 'Sync problem. Retrying'],
    };
    const [ic, text] = map[st.state];
    const clickable = st.state === 'needs-connect' || st.state === 'error';
    const el = clickable
      ? h('button', { type: 'button', class: 'sync-status', on: { click: () => (st.state === 'error' ? this.s.requestSync(0) : this.actions.connect()) } })
      : h('div', { class: 'sync-status', role: 'status' });
    el.dataset.state = st.state;
    el.title = st.message ?? (st.lastSyncAt ? `Last synced ${formatDate(st.lastSyncAt)}` : text);
    append2(el, icon(ic, 18), h('span', {}, text));
    this.statusEl.replaceWith(el);
    this.statusEl = el;
    const n = this.current();
    if (n && st.state !== 'saving') this.savedEl.textContent = `Edited ${formatDate(n.updatedAt)}`;
  }

  // ---------- keyboard ----------

  private onKey(e: KeyboardEvent) {
    if (document.querySelector('dialog[open]')) return;
    const mod = isMac ? e.metaKey : e.ctrlKey;
    if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (this.focus) this.toggleFocus(false);
      this.setView('list');
      this.searchInput.focus();
      this.searchInput.select();
    } else if (e.altKey && !mod && e.code === 'KeyN') {
      e.preventDefault();
      this.newNote();
    } else if (e.altKey && !mod && e.code === 'KeyL') {
      e.preventDefault();
      this.actions.lock();
    } else if (mod && !e.altKey && e.key.toLowerCase() === 'e') {
      e.preventDefault();
      if (this.selected) this.cycleMode();
    } else if (mod && e.key === '.') {
      e.preventDefault();
      if (this.selected) this.toggleFocus();
    } else if (mod && e.key.toLowerCase() === 's') {
      e.preventDefault();
      void this.s.flush().then(() => toast('Saved. Encrypted on this device.'));
    } else if (e.key === 'Escape' && this.focus) {
      this.toggleFocus(false);
    }
  }

  showHelp() {
    const row = (k: string, v: string) => h('tr', {}, h('td', {}, v), h('td', {}, h('kbd', {}, k)));
    const alt = isMac ? '⌥' : 'Alt';
    void modal('Shortcuts and formatting', () =>
      h(
        'div',
        {},
        h('section', {},
          h('h3', {}, 'Keyboard'),
          h('table', { class: 'shortcuts' }, h('tbody', {},
            row(`${MOD} K`, 'Search'),
            row(`${alt} N`, 'New note'),
            row(`${MOD} E`, 'Switch Write / Split / Read'),
            row(`${MOD} .`, 'Focus mode'),
            row(`${MOD} S`, 'Save now'),
            row(`${alt} L`, 'Lock'),
            row('Esc', 'Leave focus mode'),
          )),
        ),
        h('section', {},
          h('h3', {}, 'Formatting'),
          h('table', { class: 'shortcuts' }, h('tbody', {},
            row('# Heading', 'Heading'),
            row('**bold**  *italic*', 'Emphasis'),
            row('- [ ] task', 'Checklist (tick it in the preview)'),
            row('$a^2+b^2=c^2$', 'Inline math'),
            row('$$ \\int_0^1 x\\,dx $$', 'Display math'),
            row('`code`', 'Code'),
            row('[text](https://…)', 'Link'),
          )),
          h('p', { class: 'hint' }, 'Images from the internet are shown as links. Loading them would tell their server when you read the note.'),
        ),
      ),
    undefined);
  }
}

function append2(el: HTMLElement, ...nodes: Node[]) {
  for (const n of nodes) el.appendChild(n);
}
