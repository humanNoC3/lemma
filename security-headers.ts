// Single source of truth for the security headers.
// Used for: dist/_headers (Cloudflare Pages / Netlify), `vite preview`, and the <meta> CSP fallback.

const csp: Record<string, string[]> = {
  'default-src': ["'none'"],
  'script-src': ["'self'"],
  'style-src': ["'self'"],
  // KaTeX positions math glyphs with inline style="" attributes. Attributes only — never <style> or scripts.
  'style-src-attr': ["'unsafe-inline'"],
  // Remote images are blocked on purpose: they would tell a server when and where you read a note.
  'img-src': ["'self'", 'data:', 'blob:'],
  'font-src': ["'self'"],
  'connect-src': ["'self'", 'https://www.googleapis.com', 'https://oauth2.googleapis.com'],
  'manifest-src': ["'self'"],
  'worker-src': ["'self'"],
  'form-action': ["'none'"],
  'frame-ancestors': ["'none'"],
  'base-uri': ["'none'"],
  'object-src': ["'none'"],
  'require-trusted-types-for': ["'script'"],
  'trusted-types': ['dompurify', 'lemma-sw'],
};

const serialize = (omit: string[] = []) =>
  Object.entries(csp)
    .filter(([k]) => !omit.includes(k))
    .map(([k, v]) => `${k} ${v.join(' ')}`)
    .join('; ');

export const CONTENT_SECURITY_POLICY = serialize();
/** <meta> cannot carry frame-ancestors; the header version does. */
export const META_CSP = serialize(['frame-ancestors']);

export const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy': CONTENT_SECURITY_POLICY,
  'Strict-Transport-Security': 'max-age=63072000; includeSubDomains',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  // Lets the Google sign-in popup report back; still isolates us from other sites' windows.
  'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy':
    'accelerometer=(), autoplay=(), bluetooth=(), browsing-topics=(), camera=(), display-capture=(), geolocation=(), gyroscope=(), hid=(), magnetometer=(), microphone=(), midi=(), payment=(), serial=(), usb=(), xr-spatial-tracking=()',
  'X-Permitted-Cross-Domain-Policies': 'none',
};

/** Cloudflare Pages `_headers` file. */
export function headersFile(): string {
  const lines = ['/*', ...Object.entries(SECURITY_HEADERS).map(([k, v]) => `  ${k}: ${v}`)];
  lines.push('', '/assets/*', '  Cache-Control: public, max-age=31536000, immutable');
  lines.push('', '/sw.js', '  Cache-Control: no-cache');
  lines.push('', '/index.html', '  Cache-Control: no-cache');
  lines.push('', '/auth/callback/*', '  Cache-Control: no-store');
  return lines.join('\n') + '\n';
}
