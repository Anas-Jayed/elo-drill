/**
 * Same-origin URL resolver for community pool files (`?pool=<id>` deep links
 * and `community/index.json` entries).
 *
 * Security invariant (Idea #9): never fetch arbitrary cross-origin URLs
 * (`http://`, `https://`, `//`, `javascript:`, `data:`) or traverse outside the
 * app's base path (`..`). Only relative paths under `BASE_URL` are permitted.
 */

const UNSAFE_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

export function resolveSameOriginPoolUrl(file: string, baseUrl: string): string | null {
  if (typeof file !== 'string') return null;
  const trimmed = file.trim();
  if (trimmed.length === 0) return null;

  // Reject absolute schemes (http:, https:, data:, javascript:, etc.) and protocol-relative URLs
  if (UNSAFE_SCHEME_RE.test(trimmed) || trimmed.startsWith('//')) {
    return null;
  }

  // Reject backslashes and control characters
  if (trimmed.includes('\\') || /[\u0000-\u001F\u007F]/.test(trimmed)) {
    return null;
  }

  // Strip leading slashes and check path segments for traversal (`..`)
  const rel = trimmed.replace(/^\/+/, '');
  if (rel.length === 0) return null;

  const pathOnly = rel.split(/[?#]/, 1)[0];
  const segments = pathOnly.split('/');
  if (segments.some((seg) => seg === '..' || seg === '.')) {
    return null;
  }

  // Reject query/hash smuggling in static pool file paths
  if (rel.includes('?') || rel.includes('#')) {
    return null;
  }

  const normalizedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  return `${normalizedBase}${rel}`;
}

const SAFE_POOL_ID_RE = /^[a-zA-Z0-9._-]{1,80}$/;

/**
 * Validates a community pool slug ID for `?pool=<id>` deep links.
 * Prevents arbitrary URLs or injected characters in deep-link query params.
 */
export function isValidCommunityPoolId(id: string): boolean {
  return typeof id === 'string' && SAFE_POOL_ID_RE.test(id.trim());
}

/**
 * Builds a clean same-origin share URL (`<origin><pathname>?pool=<id>`) for a
 * community starter pack, stripping unrelated query params and hashes.
 */
export function buildSameOriginPoolShareUrl(poolId: string, currentHref: string): string | null {
  const trimmed = poolId.trim();
  if (!isValidCommunityPoolId(trimmed)) return null;
  try {
    const url = new URL(currentHref);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    url.search = '';
    url.hash = '';
    url.searchParams.set('pool', trimmed);
    return url.toString();
  } catch {
    return null;
  }
}
