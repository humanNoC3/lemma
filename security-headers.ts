// Single source of truth for the security headers.
// Used for: dist/_headers (Cloudflare Pages / Netlify), `vite preview`, and the <meta> CSP fallback.

type Policy = Record<string, string[]>;

/** The notes app: only our own code runs here. */
const MAIN: Policy = {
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

/** The separate sign-in window: the only place Google's sign-in library may load (as Google documents). */
const AUTH: Policy = {
  'default-src': ["'none'"],
  'script-src': ["'self'", 'https://accounts.google.com/gsi/client'],
  'style-src': ["'self'", 'https://accounts.google.com/gsi/style'],
  'frame-src': ['https://accounts.google.com/gsi/'],
  'connect-src': ['https://accounts.google.com/gsi/'],
  'img-src': ["'self'", 'data:'],
  'font-src': ["'self'"],
  'form-action': ["'none'"],
  'frame-ancestors': ["'none'"],
  'base-uri': ["'none'"],
  'object-src': ["'none'"],
};

const serialize = (p: Policy, omit: string[] = []) =>
  Object.entries(p)
    .filter(([k]) => !omit.includes(k))
    .map(([k, v]) => `${k} ${v.join(' ')}`)
    .join('; ');

export const CONTENT_SECURITY_POLICY = serialize(MAIN);
export const AUTH_CONTENT_SECURITY_POLICY = serialize(AUTH);

export const AUTH_PATH = '/auth/google/';

/** The service worker only ever talks to our own origin. */
export const SW_CONTENT_SECURITY_POLICY = "default-src 'none'; connect-src 'self'";

/** CSP for a request path. */
export function cspFor(path: string): string {
  if (path === '/sw.js') return SW_CONTENT_SECURITY_POLICY;
  return path.startsWith(AUTH_PATH) ? AUTH_CONTENT_SECURITY_POLICY : CONTENT_SECURITY_POLICY;
}

/** <meta> cannot carry frame-ancestors; the header version does. */
export function metaCspFor(path: string): string {
  return serialize(path.startsWith(AUTH_PATH) ? AUTH : MAIN, ['frame-ancestors']);
}

/** Headers for every response (CSP is added per path). */
export const SECURITY_HEADERS: Record<string, string> = {
  'Strict-Transport-Security': 'max-age=63072000; includeSubDomains',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  // Lets sign-in popups report back; still isolates us from other sites' windows.
  'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy':
    'accelerometer=(), autoplay=(), browsing-topics=(), camera=(), display-capture=(), geolocation=(), gyroscope=(), hid=(), magnetometer=(), microphone=(), midi=(), payment=(), serial=(), usb=(), xr-spatial-tracking=()',
  'X-Permitted-Cross-Domain-Policies': 'none',
};

/**
 * Cloudflare Pages `_headers`. CSP is set per path (never on /*), because Cloudflare joins duplicate
 * headers and two CSPs would both apply. Pages without a header still carry the <meta> CSP.
 */
export function headersFile(): string {
  const block = (path: string, headers: Record<string, string>) => [path, ...Object.entries(headers).map(([k, v]) => `  ${k}: ${v}`), ''];
  return [
    ...block('/*', SECURITY_HEADERS),
    ...block('/', { 'Content-Security-Policy': CONTENT_SECURITY_POLICY, 'Cache-Control': 'no-cache' }),
    ...block('/index.html', { 'Content-Security-Policy': CONTENT_SECURITY_POLICY, 'Cache-Control': 'no-cache' }),
    ...block(AUTH_PATH, { 'Content-Security-Policy': AUTH_CONTENT_SECURITY_POLICY, 'Cache-Control': 'no-store' }),
    ...block(`${AUTH_PATH}index.html`, { 'Content-Security-Policy': AUTH_CONTENT_SECURITY_POLICY, 'Cache-Control': 'no-store' }),
    ...block('/assets/*', { 'Cache-Control': 'public, max-age=31536000, immutable' }),
    ...block('/sw.js', { 'Cache-Control': 'no-cache', 'Content-Security-Policy': SW_CONTENT_SECURITY_POLICY }),
  ].join('\n');
}
