/**
 * Same-origin URL resolver for community pool files (`?pool=<id>` deep links
 * and `community/index.json` entries).
 *
 * Security invariant (Idea #9): never fetch arbitrary cross-origin URLs
 * (`http://`, `https://`, `//`, `javascript:`, `data:`) or traverse outside the
 * app's base path (`..`). Only relative paths under `BASE_URL` are permitted.
 */

const UNSAFE_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const AUTHORITY_USERINFO_RE = /^https?:\/\/[^/?#]*@/i;

export function resolveSameOriginPoolUrl(file: string, baseUrl: string): string | null {
  if (typeof file !== 'string' || typeof baseUrl !== 'string') return null;
  const trimmed = file.trim();
  if (trimmed.length === 0) return null;

  // Reject absolute schemes (http:, https:, data:, javascript:, etc.),
  // protocol-relative URLs, and embedded-credential markers (`@`) in path or base.
  if (
    UNSAFE_SCHEME_RE.test(trimmed) ||
    trimmed.startsWith('//') ||
    trimmed.includes('@') ||
    baseUrl.includes('@')
  ) {
    return null;
  }

  // Reject backslashes and control characters
  if (trimmed.includes('\\') || /[\u0000-\u001F\u007F]/.test(trimmed)) {
    return null;
  }

  // Reject query/hash smuggling in static pool file paths
  if (trimmed.includes('?') || trimmed.includes('#')) {
    return null;
  }

  // Strip leading slashes and re-check against scheme smuggling (e.g. `/https://evil.example/x`)
  const rel = trimmed.replace(/^\/+/, '');
  if (rel.length === 0 || UNSAFE_SCHEME_RE.test(rel)) return null;

  const segments = rel.split('/');
  for (const seg of segments) {
    if (seg === '..' || seg === '.') return null;
    if (seg.includes('%')) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(seg);
      } catch {
        return null;
      }
      if (
        decoded === '..' ||
        decoded === '.' ||
        decoded.includes('/') ||
        decoded.includes('\\') ||
        decoded.includes('@') ||
        decoded.includes(':') ||
        /[\u0000-\u001F\u007F]/.test(decoded)
      ) {
        return null;
      }
    }
  }

  const normalizedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  return `${normalizedBase}${rel}`;
}

const SAFE_POOL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;

/**
 * Validates a community pool slug ID for `?pool=<id>` deep links.
 * Prevents arbitrary URLs, hidden/dotfile slugs (`.`, `..`, `.env`), path
 * traversal (`..`), or injected characters in deep-link query params.
 */
export function isValidCommunityPoolId(id: string): boolean {
  if (typeof id !== 'string') return false;
  const trimmed = id.trim();
  if (!SAFE_POOL_ID_RE.test(trimmed)) return false;
  return !trimmed.includes('..');
}

/**
 * Builds a clean same-origin share URL (`<origin><pathname>?pool=<id>`) for a
 * community starter pack, stripping unrelated query params and hashes.
 * Rejects non-HTTP(S) schemes and embedded-credential URLs (`user:pass@host`).
 */
export function buildSameOriginPoolShareUrl(poolId: string, currentHref: string): string | null {
  const trimmed = poolId.trim();
  if (!isValidCommunityPoolId(trimmed)) return null;
  if (typeof currentHref !== 'string') return null;
  const trimmedHref = currentHref.trim();
  if (AUTHORITY_USERINFO_RE.test(trimmedHref)) return null;
  try {
    const url = new URL(trimmedHref);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username !== '' || url.password !== '') return null;
    url.search = '';
    url.hash = '';
    url.searchParams.set('pool', trimmed);
    return url.toString();
  } catch {
    return null;
  }
}
