#!/usr/bin/env node
/**
 * Post-build dist hygiene gate (run after `npm run build`; also wired into CI).
 *
 * Fails when dist/ contains either:
 *   1. Stale terms — wording that advertises features no longer shipped in the
 *      production bundle (the experimental neural knowledge-tracing / MLP
 *      network, drift guard, replay buffer, FSRS-5-era scheduler claims).
 *      Confirmed literally zero on a fresh build during the 2026-12-24 audit;
 *      the shipped bundle must stay at zero.
 *   2. Source maps — production builds must never emit *.map files, nor an
 *      INLINE source map (`sourceMappingURL=data:` inside a bundled file).
 *      (Inline-map check added per reviewer follow-up 2026-12-25; the
 *      stale-term patterns above stay deliberately broad — fresh builds are
 *      verified to match zero.)
 *
 * Usage: node scripts/check-dist.mjs [distDir]   (default: dist)
 * Exit 0 = clean. Exit 1 = violation(s) found, each printed as file: terms.
 */
import { access, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const distDir = process.argv[2] ?? 'dist';

/**
 * Case-insensitive stale-term patterns (regex sources), deliberately broad to
 * catch casing and punctuation variants:
 *   - pr[ée]-?entr[ae][iî]n\w*  covers "pré-entraîné", "pre-entrainé",
 *     "pré-entrainé", "preentrainé"… (circumflex-î included)
 *   - knowledge[ -]?tracing / replay[ -]?buffer / drift[ -]?guard  cover space
 *     and hyphen variants of the removed subsystems.
 *   - fsrs[ -]?5  covers "FSRS-5", "FSRS 5", "FSRS5" (but NOT "FSRS-6").
 * All patterns were verified to have zero matches on the current dist/.
 */
const STALE_TERM_PATTERNS = [
  'neural',
  'neuron',
  'neuronal',
  'mlp',
  'pretrained',
  'pr[ée]-?entr[ae][iî]n\\w*',
  'knowledge[ -]?tracing',
  'replay[ -]?buffer',
  'drift[ -]?guard',
  'fsrs[ -]?5',
];
const STALE_REGEXES = STALE_TERM_PATTERNS.map((p) => new RegExp(p, 'i'));

async function* walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.isFile()) yield full;
  }
}

let filesScanned = 0;
const violations = [];

try {
  await access(join(distDir, 'index.html'));
} catch {
  console.error(
    `check-dist: '${distDir}/index.html' not found — run 'npm run build' first (or pass the dist dir as argument).`,
  );
  process.exit(1);
}

// Verify strict production CSP meta tag via exact directive parsing (B-16 / NB-21).
function parseCspDirectives(cspContent) {
  const directives = new Map();
  for (const part of cspContent.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const tokens = trimmed.split(/\s+/);
    const name = tokens[0].toLowerCase();
    const value = tokens.slice(1).join(' ');
    if (directives.has(name)) {
      return { error: `duplicate CSP directive "${name}"` };
    }
    directives.set(name, value);
  }
  return { directives };
}

const indexHtml = await readFile(join(distDir, 'index.html'), 'utf8');
const cspMatches = [
  ...indexHtml.matchAll(
    /<meta\b[^>]*http-equiv\s*=\s*(?:"Content-Security-Policy"|'Content-Security-Policy')[^>]*content\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>/gi
  ),
];
if (cspMatches.length !== 1) {
  violations.push(
    `${join(distDir, 'index.html')}: expected exactly 1 production Content-Security-Policy meta tag (found ${cspMatches.length})`
  );
} else {
  const parsedCsp = parseCspDirectives(cspMatches[0][1] ?? cspMatches[0][2] ?? '');
  if (parsedCsp.error) {
    violations.push(`${join(distDir, 'index.html')}: invalid CSP (${parsedCsp.error})`);
  } else {
    const expectedExact = {
      'default-src': "'self'",
      'script-src': "'self'",
      'style-src': "'self' 'unsafe-inline' https://fonts.googleapis.com",
      'font-src': "'self' https://fonts.gstatic.com",
      'img-src': "'self' data: blob:",
      'connect-src': "'self' https://openrouter.ai",
      'object-src': "'none'",
      'base-uri': "'self'",
      'form-action': "'none'",
    };
    for (const [dirName, expectedVal] of Object.entries(expectedExact)) {
      const actualVal = parsedCsp.directives.get(dirName);
      if (actualVal !== expectedVal) {
        violations.push(
          `${join(distDir, 'index.html')}: CSP "${dirName}" mismatch (expected "${expectedVal}", got "${actualVal ?? '<missing>'}")`
        );
      }
    }
  }
}

for await (const file of walk(distDir)) {
  filesScanned += 1;
  if (file.endsWith('.map')) {
    violations.push(`${file}: source map present`);
    continue;
  }
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    violations.push(`${file}: unreadable file`);
    continue;
  }
  // Inline source maps (reviewer follow-up 2026-12-25): a `//# sourceMappingURL=data:...`
  // comment embeds the map in the file itself, bypassing the *.map check above.
  if (text.includes('sourceMappingURL=data:')) {
    violations.push(`${file}: inline source map (sourceMappingURL=data:)`);
  }
  // Safari < 16.4 throws a parse-time SyntaxError on JS regex lookbehind literals
  // (`(?<=...)` / `(?<!...)`). Ban them across all shipped JS chunks.
  if (file.endsWith('.js') && /\(\?<[=!]/.test(text)) {
    violations.push(`${file}: regex lookbehind literal found (breaks Safari < 16.4)`);
  }
  const matched = [];
  for (const re of STALE_REGEXES) {
    const m = text.match(re);
    if (m) matched.push(m[0]);
  }
  if (matched.length > 0) {
    violations.push(`${file}: stale term(s): ${matched.join(', ')}`);
  }
}

if (violations.length > 0) {
  console.error(
    `check-dist FAILED — ${violations.length} violation(s) in ${filesScanned} scanned file(s):`,
  );
  for (const v of violations) console.error(`  ${v}`);
  process.exit(1);
}

console.log(
  `check-dist PASSED — ${filesScanned} file(s) scanned, 0 stale-term matches, 0 source maps, 0 JS lookbehinds.`,
);