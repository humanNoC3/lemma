// Markdown + LaTeX → safe HTML.
// Pipeline: marked (GFM, raw HTML escaped) with math extensions → KaTeX (trust:false) → DOMPurify (strict) → TrustedHTML.
// Every byte of HTML that reaches the page passes through DOMPurify last.

import DOMPurify from 'dompurify';
import katex from 'katex';
import { Marked, type Tokens, type TokenizerAndRendererExtension } from 'marked';

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function tex(src: string, displayMode: boolean): string {
  const html = katex.renderToString(src, {
    displayMode,
    throwOnError: false,
    trust: false, // blocks \href, \url, \includegraphics, \htmlClass … (no links or HTML from math)
    strict: 'ignore',
    output: 'html',
    maxSize: 50,
    maxExpand: 1000, // stops macro-expansion bombs
  });
  const tag = displayMode ? 'div' : 'span';
  return `<${tag} class="math ${displayMode ? 'math-display' : 'math-inline'}" role="img" aria-label="${escapeHtml(src)}">${html}</${tag}>`;
}

const blockMath: TokenizerAndRendererExtension = {
  name: 'blockMath',
  level: 'block',
  start: (src) => {
    const m = src.search(/\$\$|\\\[/);
    return m < 0 ? undefined : m;
  },
  tokenizer(src) {
    const m = /^(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\])[ \t]*(?:\n+|$)/.exec(src);
    if (m) return { type: 'blockMath', raw: m[0], text: (m[1] ?? m[2] ?? '').trim() };
    return undefined;
  },
  renderer: (t) => tex(t.text as string, true),
};

const inlineMath: TokenizerAndRendererExtension = {
  name: 'inlineMath',
  level: 'inline',
  start: (src) => {
    const m = src.search(/\$|\\\(/);
    return m < 0 ? undefined : m;
  },
  tokenizer(src) {
    // $$…$$ inline → display; \(…\) and $…$ → inline.
    // $…$ needs non-space just inside both dollars and no digit right after the closing one ("$5 and $10" stays text).
    let m = /^\$\$([\s\S]+?)\$\$/.exec(src);
    if (m) return { type: 'inlineMath', raw: m[0], text: m[1]!.trim(), display: true };
    m = /^\\\(([\s\S]+?)\\\)/.exec(src);
    if (m) return { type: 'inlineMath', raw: m[0], text: m[1]!.trim(), display: false };
    m = /^\$(?![\s$])((?:\\[\s\S]|[^\\$\n])+?)(?<![\s\\])\$(?!\d)/.exec(src);
    if (m) return { type: 'inlineMath', raw: m[0], text: m[1]!, display: false };
    return undefined;
  },
  renderer: (t) => tex(t.text as string, Boolean(t.display)),
};

const SAFE_IMG = /^(data:image\/(png|jpe?g|gif|webp);base64,|blob:)/i;

const md = new Marked({ gfm: true, breaks: true, async: false });
md.use({
  extensions: [blockMath, inlineMath],
  renderer: {
    // Raw HTML in a note is shown as text, never parsed. Removes HTML injection as a class;
    // DOMPurify below remains a second, independent layer.
    html({ text }: Tokens.HTML | Tokens.Tag) {
      return escapeHtml(text);
    },
    checkbox({ checked }: Tokens.Checkbox) {
      return `<input type="checkbox" class="lm-task"${checked ? ' checked' : ''}> `;
    },
    image({ href, text }: Tokens.Image) {
      if (SAFE_IMG.test(href)) return `<img src="${escapeHtml(href)}" alt="${escapeHtml(text)}">`;
      // Remote images would leak when and where you read the note. Show a link instead.
      return `<a href="${escapeHtml(href)}" class="lm-remote-img">Image: ${escapeHtml(text || href)}</a>`;
    },
  },
});

// ---------- sanitizer ----------

let hooksInstalled = false;
function installHooks() {
  if (hooksInstalled) return;
  hooksInstalled = true;
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    const el = node as Element;
    if (el.hasAttribute?.('style')) {
      // Inline styles are kept only for KaTeX layout, and never anything that can load or run.
      const style = el.getAttribute('style') ?? '';
      if (!el.closest('.katex') || /url\s*\(|image-set|expression|@import|\\|behavior|binding|javascript/i.test(style)) {
        el.removeAttribute('style');
      }
    }
    if (el.tagName === 'A') {
      const href = el.getAttribute('href') ?? '';
      if (/^(https?:|mailto:)/i.test(href)) {
        el.setAttribute('target', '_blank');
        el.setAttribute('rel', 'noopener noreferrer nofollow');
      } else if (!href.startsWith('#')) {
        el.removeAttribute('href');
      }
    } else if (el.tagName === 'IMG') {
      if (!SAFE_IMG.test(el.getAttribute('src') ?? '')) el.remove(); // no remote or broken images at all
    } else if (el.tagName === 'INPUT') {
      if (el.getAttribute('type') !== 'checkbox') el.remove();
      else el.removeAttribute('name');
    }
  });
}

const PURIFY_CONFIG = {
  USE_PROFILES: { html: true, svg: true }, // svg: KaTeX draws √ and stretchy arrows with <svg><path>
  FORBID_TAGS: [
    'style', 'form', 'button', 'select', 'option', 'textarea', 'iframe', 'frame', 'object', 'embed',
    'link', 'meta', 'base', 'video', 'audio', 'source', 'track', 'picture', 'dialog', 'template',
    'foreignObject', 'use', 'image', 'animate', 'set', 'animateMotion', 'animateTransform', 'filter', 'script',
  ],
  FORBID_ATTR: ['srcset', 'action', 'formaction', 'xlink:href', 'href:xlink', 'ping', 'autofocus'],
  ALLOW_DATA_ATTR: false,
  ALLOW_UNKNOWN_PROTOCOLS: false,
  SANITIZE_DOM: true,
  SANITIZE_NAMED_PROPS: true,
  ADD_ATTR: ['target'],
};

/** Sanitize arbitrary HTML. Returns TrustedHTML where the browser supports Trusted Types. */
export function sanitize(html: string): string {
  installHooks();
  return DOMPurify.sanitize(html, { ...PURIFY_CONFIG, RETURN_TRUSTED_TYPE: true }) as unknown as string;
}

/** For tests and string use. */
export function sanitizeToString(html: string): string {
  installHooks();
  return DOMPurify.sanitize(html, { ...PURIFY_CONFIG, RETURN_TRUSTED_TYPE: false });
}

export function markdownToUnsafeHtml(src: string): string {
  return md.parse(src) as string;
}

/** The only function the UI uses to put note content into the page. */
export function renderMarkdown(src: string): string {
  return sanitize(markdownToUnsafeHtml(src));
}

export function renderMarkdownToString(src: string): string {
  return sanitizeToString(markdownToUnsafeHtml(src));
}
