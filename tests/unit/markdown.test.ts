// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { renderMarkdownToString as render, sanitizeToString } from '../../src/render/markdown';
import { findTaskMarkers, toggleTask } from '../../src/render/tasks';

const XSS_PAYLOADS = [
  '<script>alert(1)</script>',
  '<img src=x onerror=alert(1)>',
  '<svg onload=alert(1)>',
  '<svg><script>alert(1)</script></svg>',
  '<a href="javascript:alert(1)">x</a>',
  '<a href="JaVaScRiPt:alert(1)">x</a>',
  '<a href="data:text/html,<script>alert(1)</script>">x</a>',
  '<iframe src="https://evil.example"></iframe>',
  '<object data="x"></object>',
  '<embed src="x">',
  '<form action="https://evil.example"><input name=a></form>',
  '<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>',
  '<div style="background:url(https://evil.example/x)">x</div>',
  '<meta http-equiv="refresh" content="0;url=https://evil.example">',
  '<base href="https://evil.example/">',
  '<link rel=stylesheet href="https://evil.example/x.css">',
  '<style>@import "https://evil.example/x.css"</style>',
  '[click](javascript:alert(1))',
  '[click](vbscript:msgbox(1))',
  '![x](https://evil.example/track.png)',
  '<img src="https://evil.example/track.png">',
  '<img srcset="https://evil.example/a.png 1x">',
  '<details open ontoggle=alert(1)>',
  '<input autofocus onfocus=alert(1)>',
  '<svg><use href="data:image/svg+xml,<svg id=x><script>alert(1)</script></svg>#x"></use></svg>',
  '<svg><foreignObject><img src=x onerror=alert(1)></foreignObject></svg>',
  '<svg><animate attributeName=href values=javascript:alert(1) /></svg>',
  '<form id=x></form><button form=x formaction=javascript:alert(1)>x',
  '<img name=getElementById src=x>',
  '$\\href{javascript:alert(1)}{x}$',
  '$\\url{javascript:alert(1)}$',
  '$$\\htmlClass{x}{y}\\htmlStyle{color:red}{z}$$',
  '$\\includegraphics{https://evil.example/x.png}$',
  '<a href="https://ok.example" onclick="alert(1)">ok</a>',
];

function parse(html: string): Document {
  return new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
}

function assertSafe(html: string) {
  const doc = parse(html);
  expect(doc.querySelector('script, iframe, object, embed, form, meta, base, link, style, foreignObject, use, animate, button')).toBeNull();
  for (const el of doc.querySelectorAll('*')) {
    for (const a of el.attributes) {
      expect(a.name.startsWith('on'), `${el.tagName} has ${a.name}`).toBe(false);
      expect(a.value).not.toMatch(/^\s*(javascript|vbscript|data:text)/i);
      if (a.name === 'style') expect(a.value).not.toMatch(/url\s*\(/i);
      expect(a.name).not.toBe('srcset');
    }
  }
  for (const img of doc.querySelectorAll('img')) {
    expect(img.getAttribute('src') ?? '').toMatch(/^(data:image\/|blob:)/);
  }
  for (const input of doc.querySelectorAll('input')) expect(input.getAttribute('type')).toBe('checkbox');
  expect(doc.querySelector('[name=getElementById]')).toBeNull();
}

describe('XSS protection', () => {
  for (const p of XSS_PAYLOADS) {
    it(`neutralizes ${p.slice(0, 60)}`, () => {
      assertSafe(render(p));
      assertSafe(render(`text\n\n${p}\n\nmore`));
      assertSafe(sanitizeToString(p));
    });
  }

  it('turns remote images into links (privacy) and keeps safe links working', () => {
    const html = render('![chart](https://example.com/c.png) [site](https://example.com)');
    const doc = parse(html);
    expect(doc.querySelector('img')).toBeNull();
    const links = [...doc.querySelectorAll('a')];
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['https://example.com/c.png', 'https://example.com']);
    for (const a of links) {
      expect(a.getAttribute('rel')).toBe('noopener noreferrer nofollow');
      expect(a.getAttribute('target')).toBe('_blank');
    }
  });

  it('keeps inline data: images', () => {
    const src = 'data:image/png;base64,iVBORw0KGgo=';
    expect(parse(render(`![dot](${src})`)).querySelector('img')?.getAttribute('src')).toBe(src);
  });
});

describe('raw HTML in notes', () => {
  it('is shown as text, not parsed', () => {
    const doc = parse(render('<b>bold?</b> and <img src=x onerror=alert(1)>'));
    expect(doc.querySelector('b, img')).toBeNull();
    expect(doc.body.textContent).toContain('<b>bold?</b> and <img src=x onerror=alert(1)>');
  });

  it('still sanitizes HTML given straight to the sanitizer', () => {
    assertSafe(sanitizeToString('<img src=x onerror=alert(1)><a href="javascript:x">y</a>'));
  });
});

describe('math', () => {
  it('renders inline and display math with KaTeX', () => {
    const doc = parse(render('Euler: $e^{i\\pi}+1=0$\n\n$$\\int_0^1 x^2\\,dx = \\tfrac13$$'));
    expect(doc.querySelectorAll('.math-inline .katex').length).toBe(1);
    expect(doc.querySelectorAll('.math-display .katex-display').length).toBe(1);
    expect(doc.querySelector('.math-inline')?.getAttribute('aria-label')).toBe('e^{i\\pi}+1=0');
  });

  it('supports \\( \\) and \\[ \\] delimiters', () => {
    const doc = parse(render('Inline \\(a^2+b^2=c^2\\)\n\n\\[\\sum_{n=1}^\\infty \\frac1{n^2}=\\frac{\\pi^2}6\\]'));
    expect(doc.querySelectorAll('.math-inline').length).toBe(1);
    expect(doc.querySelectorAll('.math-display').length).toBe(1);
  });

  it('leaves prices alone', () => {
    const doc = parse(render('It costs $5 and $10.'));
    expect(doc.querySelector('.math')).toBeNull();
    expect(doc.body.textContent).toContain('$5 and $10');
  });

  it('keeps square roots (SVG) intact', () => {
    const doc = parse(render('$\\sqrt{2}$'));
    expect(doc.querySelector('.math svg path')).not.toBeNull();
  });

  it('shows errors instead of crashing on bad TeX', () => {
    expect(() => render('$\\frac{1}{$ and $$\\begin{x}$$')).not.toThrow();
  });

  it('survives a macro-expansion bomb', () => {
    const bomb = '$\\def\\a{\\a\\a}\\a$';
    expect(() => render(bomb)).not.toThrow();
  });

  it('does not treat math inside code as math', () => {
    const doc = parse(render('`$x$`\n\n```\n$$y$$\n```'));
    expect(doc.querySelector('.math')).toBeNull();
  });
});

describe('checklists', () => {
  const src = [
    '- [ ] one',
    '- [x] two',
    '```',
    '- [ ] not a task (code)',
    '```',
    '  - [ ] nested',
    '1. [ ] numbered',
    '> - [ ] quoted',
  ].join('\n');

  it('renders interactive checkboxes in the same count as the source markers', () => {
    const doc = parse(render(src));
    const boxes = doc.querySelectorAll('input.lm-task');
    expect(boxes.length).toBe(findTaskMarkers(src).length);
    expect(boxes.length).toBe(5);
    expect((boxes[1] as HTMLInputElement).checked).toBe(true);
    expect(boxes[0]!.hasAttribute('disabled')).toBe(false);
  });

  it('toggles exactly the right marker', () => {
    const next = toggleTask(src, 0, 5)!;
    expect(next.split('\n')[0]).toBe('- [x] one');
    const back = toggleTask(next, 0, 5)!;
    expect(back).toBe(src);
    expect(toggleTask(src, 1, 5)!.split('\n')[1]).toBe('- [ ] two');
    expect(toggleTask(src, 4, 5)!.split('\n')[7]).toBe('> - [x] quoted');
  });

  it('refuses to toggle when the counts disagree', () => {
    expect(toggleTask(src, 0, 4)).toBeNull();
    expect(toggleTask(src, 9, 5)).toBeNull();
  });
});
