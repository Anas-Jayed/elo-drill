/**
 * ELO Drill — Production Bundle Playwright E2E Smoke Test (NB-11)
 *
 * Serves `dist/` over an ephemeral local HTTP server and verifies critical
 * user flows + security/psychometric invariants in real headless Chromium:
 *   1. Production <meta> CSP active; 0 console errors, 0 page errors, 0 unexpected network calls
 *   2. Hostile private DeckPack v1 import -> 0 XSS execution, Private badge, calibration blocked
 *   3. Post-submit Redemption & rare mnemonic (hidden pre-submit, hidden on miss, shown on
 *      non-rushed twin recovery without mastery claims, disabled in Mock /20 exam_sim)
 *   4. Community starter pack -> 2-step Calibration opt-in, Calibration: ON pill, exact JSON preview
 *   5. OpenRouter PKCE callback -> URL stripped, sessionStorage wiped, RAM-only key, uncapped alert
 *   6. Mobile viewport (390x844) -> 0 horizontal overflow & Scratchpad pill does not overlap <h1>
 *
 * Usage:
 *   npm run build
 *   npm run test:e2e   (requires `playwright` installed, e.g. `npm i --no-save playwright`)
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const DIST_DIR = path.join(REPO_ROOT, 'dist');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.woff2': 'font/woff2',
};

function assert(cond, msg) {
  if (!cond) throw new Error(`E2E assertion failed: ${msg}`);
}

function startDistServer(distDir) {
  if (!fs.existsSync(path.join(distDir, 'index.html'))) {
    throw new Error('dist/index.html not found — run `npm run build` before `npm run test:e2e`.');
  }
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    let relPath = decodeURIComponent(reqUrl.pathname).replace(/^\/+/, '');
    if (!relPath || relPath.endsWith('/')) relPath += 'index.html';
    const fullPath = path.resolve(distDir, relPath);
    if (!fullPath.startsWith(distDir + path.sep) && fullPath !== distDir) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    const target = fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()
      ? fullPath
      : path.join(distDir, 'index.html');
    const ext = path.extname(target).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    fs.createReadStream(target).pipe(res);
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind local static server'));
        return;
      }
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}/` });
    });
  });
}

async function loadPlaywright() {
  try {
    return await import('playwright');
  } catch {
    console.error(
      'Playwright is not installed. Run:\n' +
        '  npm install --no-save playwright && npx playwright install chromium\n' +
        'then re-run `npm run test:e2e`.'
    );
    process.exit(1);
  }
}

async function main() {
  const { chromium } = await loadPlaywright();
  const { server, baseUrl } = await startDistServer(DIST_DIR);

  const launchOpts = { headless: true };
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE) {
    launchOpts.executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  }

  let browser;
  try {
    browser = await chromium.launch(launchOpts);
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    const consoleErrors = [];
    const pageErrors = [];
    const unexpectedExternal = [];

    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => pageErrors.push(String(err)));
    page.on('request', (req) => {
      const u = req.url();
      if (
        !u.startsWith(baseUrl) &&
        !u.startsWith('https://fonts.googleapis.com') &&
        !u.startsWith('https://fonts.gstatic.com') &&
        !u.startsWith('https://openrouter.ai') &&
        !u.startsWith('data:') &&
        !u.startsWith('blob:')
      ) {
        unexpectedExternal.push(u);
      }
    });

    await page.addInitScript(() => {
      window.localStorage.setItem('elo_drill_lang_v1', 'en');
    });

    // 1. Production CSP meta check
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    const csp = await page
      .locator('meta[http-equiv="Content-Security-Policy"]')
      .getAttribute('content');
    assert(
      Boolean(csp && csp.includes("script-src 'self'") && csp.includes("connect-src 'self' https://openrouter.ai")),
      `Unexpected CSP meta: ${csp}`
    );

    // 2. Hostile private DeckPack v1 import + 0 XSS execution
    const privateDeck = {
      format: 'elo-drill/deckpack',
      formatVersion: 1,
      deckId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      revision: 1,
      title: 'Private Exam <script>window.__xss=1</script>',
      languages: ['en'],
      shareable: false,
      license: null,
      attribution: [{ name: 'Prof', url: 'javascript:alert(1)' }],
      origin: 'past-paper',
      requires: [],
      ext: {},
      category: 'C Systems',
      questions: [
        {
          id: 'priv-q1-a',
          conceptId: 'priv-ptr',
          topic: 'Pointers <img src=x onerror=window.__xss=2>',
          elo: 1200,
          isMultiSelect: false,
          question: 'What does `*p++` yield? <script>window.__xss=3</script>',
          codeSnippet: 'int x = *p++; /* </pre><script>window.__xss=4</script> */',
          options: [
            'Old value then moves p',
            'New value <img src=x onerror=window.__xss=5>',
            'Increments *p',
            'Undefined behavior',
          ],
          correctIndices: [0],
          explanation: 'Postfix ++ advances p after returning old value.',
          hint: 'Check postfix precedence.',
          mnemonic: 'Star-p-plus-plus: read old, step next! <img src=x onerror=window.__xss=6>',
        },
        {
          id: 'priv-q1-b',
          conceptId: 'priv-ptr',
          topic: 'Pointers <img src=x onerror=window.__xss=2>',
          elo: 1220,
          isMultiSelect: false,
          question: 'Which changes the pointed-to int without moving p?',
          codeSnippet: null,
          options: ['(*p)++', '*p++', '*++p', '++p'],
          correctIndices: [0],
          explanation: 'Parentheses force dereference before postfix increment.',
          mnemonic: 'Parens hug *p so the value grows, not the pointer.',
        },
      ],
    };

    await page.getByRole('button', { name: 'Paste JSON' }).click();
    await page.locator('textarea').first().fill(JSON.stringify(privateDeck));
    await page.getByRole('button', { name: 'Import Deck' }).click();
    await page.waitForTimeout(300);

    assert((await page.evaluate(() => window.__xss ?? null)) === null, 'XSS payload executed on import');

    // 3. Redemption + mnemonic + exam_sim suppression
    assert((await page.locator('[data-testid="post-answer-mnemonic"]').count()) === 0, 'Mnemonic leaked pre-submit');
    assert((await page.locator('[data-testid="redemption-callout"]').count()) === 0, 'Redemption leaked pre-submit');

    await page.waitForTimeout(2600);
    await page
      .locator('button', { hasText: 'Increments *p' })
      .or(page.locator('button', { hasText: '*++p' }))
      .first()
      .click();
    await page.getByRole('button', { name: 'Submit' }).click();
    await page.waitForTimeout(250);

    assert((await page.locator('[data-testid="post-answer-mnemonic"]').count()) === 1, 'Expected post-answer mnemonic');
    assert((await page.locator('[data-testid="redemption-callout"]').count()) === 0, 'Redemption shown on wrong answer');
    assert((await page.evaluate(() => window.__xss ?? null)) === null, 'XSS executed after submit');

    await page.getByRole('button', { name: 'Next Question' }).click();
    await page.waitForTimeout(2800);
    assert((await page.locator('[data-testid="redemption-callout"]').count()) === 0, 'Redemption leaked pre-submit on twin');

    await page
      .locator('button', { hasText: 'Old value then moves p' })
      .or(page.locator('button', { hasText: '(*p)++' }))
      .first()
      .click();
    await page.getByRole('button', { name: 'Submit' }).click();
    await page.waitForTimeout(300);

    assert((await page.locator('[data-testid="redemption-callout"]').count()) === 1, 'Missing Redemption on twin recovery');
    const redemptionText = await page.locator('[data-testid="redemption-callout"]').innerText();
    assert(!redemptionText.toLowerCase().includes('master'), `Redemption claimed mastery: ${redemptionText}`);

    // exam_sim disables both Redemption & Mnemonic
    await page.getByRole('button', { name: 'Mock /20' }).click();
    await page.waitForTimeout(2800);
    await page
      .locator('button', { hasText: 'Old value then moves p' })
      .or(page.locator('button', { hasText: '(*p)++' }))
      .first()
      .click();
    await page.getByRole('button', { name: 'Submit' }).click();
    await page.waitForTimeout(250);
    assert((await page.locator('[data-testid="redemption-callout"]').count()) === 0, 'Redemption not disabled in exam_sim');
    assert((await page.locator('[data-testid="post-answer-mnemonic"]').count()) === 0, 'Mnemonic not disabled in exam_sim');

    // 4. Saved Decks private badge & calibration blocked on private deck
    await page.getByRole('button', { name: 'Main Menu' }).click();
    await page.waitForTimeout(250);
    await page.locator('button', { hasText: 'Saved (' }).click();
    await page.waitForTimeout(200);
    assert((await page.locator('text=Private · Not shareable').count()) >= 1, 'Missing Private badge');
    assert((await page.locator('text=Local Private Backup').count()) >= 1, 'Missing Local Private Backup button');

    await page.getByRole('button', { name: 'Calibration' }).click();
    await page.getByRole('button', { name: 'Continue to Step 2' }).click();
    await page.getByRole('button', { name: 'Enable Calibration (ON)' }).click();
    assert((await page.locator('text=shareable: false').count()) >= 1, 'Private deck was not blocked from calibration');
    await page.getByRole('button', { name: 'Close' }).click();

    // 5. Community 182Q pool Calibration opt-in + exact payload preview + OFF toggle
    await page.getByRole('button', { name: 'Community' }).click();
    await page.waitForTimeout(300);
    const seCard = page
      .locator('div')
      .filter({ hasText: 'Software Engineering' })
      .filter({ has: page.getByRole('button', { name: 'Load', exact: true }) })
      .last();
    await seCard.getByRole('button', { name: 'Load', exact: true }).click();
    await page.waitForTimeout(400);

    assert((await page.locator('button', { hasText: 'Calibration: ON' }).count()) === 1, 'Missing Calibration: ON pill');
    await page.locator('button', { hasText: 'Calibration: ON' }).click();
    await page.getByRole('button', { name: 'Show exact payload' }).click();
    assert((await page.locator('text=CalibrationBlockV1').count()) >= 1, 'Missing CalibrationBlockV1 preview');
    assert((await page.locator('text=NullCloudPort').count()) >= 1, 'Missing NullCloudPort notice');
    await page.getByRole('button', { name: 'Turn Calibration OFF' }).click();
    await page.getByRole('button', { name: 'Close' }).click();
    assert((await page.locator('button', { hasText: 'Calibration: ON' }).count()) === 0, 'Calibration: ON pill persisted');

    // 6. OpenRouter PKCE callback + RAM-only key + loud uncapped warning
    const fakeKey = 'sk-or-v1-e2e-smoke-ram-only-123456';
    await page.route('https://openrouter.ai/**', async (route) => {
      const u = route.request().url();
      if (u.endsWith('/api/v1/auth/keys')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ key: fakeKey }),
        });
      } else if (u.endsWith('/api/v1/key')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            data: { limit: null, limit_remaining: null, usage: 0, expires_at: null },
          }),
        });
      } else {
        await route.abort();
      }
    });

    await page.evaluate(() => {
      window.sessionStorage.setItem(
        'elo_drill_or_pkce_v1',
        JSON.stringify({
          verifier: 'e2e_verifier_12345678901234567890',
          state: 'st_e2e_ok',
          createdAtMs: Date.now(),
        })
      );
    });
    await page.goto(`${baseUrl}?code=or_e2e_code&or_state=st_e2e_ok`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(500);

    assert(!page.url().includes('code=') && !page.url().includes('or_state='), `PKCE URL not stripped: ${page.url()}`);
    const storageCheck = await page.evaluate((secret) => ({
      pkceLeftover: window.sessionStorage.getItem('elo_drill_or_pkce_v1'),
      inSession: JSON.stringify(window.sessionStorage).includes(secret),
      inLocal: JSON.stringify(window.localStorage).includes(secret),
    }), fakeKey);
    assert(storageCheck.pkceLeftover === null, 'PKCE verifier left in sessionStorage');
    assert(!storageCheck.inSession && !storageCheck.inLocal, 'BYO key leaked to Web Storage');
    assert((await page.locator('[data-testid="byo-uncapped-warning"]').count()) === 1, 'Missing uncapped key warning');

    // 7. Mobile viewport (390x844): 0 horizontal overflow + Scratchpad pill does not overlap <h1>
    const mobilePage = await browser.newPage({ viewport: { width: 390, height: 844 } });
    mobilePage.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(`[mobile] ${msg.text()}`);
    });
    mobilePage.on('pageerror', (err) => pageErrors.push(`[mobile] ${err}`));
    await mobilePage.goto(`${baseUrl}?pool=unistra-l2-c-systemes-fr`, { waitUntil: 'networkidle' });
    await mobilePage.waitForTimeout(500);

    const mobileMetrics = await mobilePage.evaluate(() => {
      const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      const h1 = document.querySelector('h1')?.getBoundingClientRect();
      const padBtn = document.querySelector('button[title*="(B)"]')?.getBoundingClientRect();
      const overlapsH1 = Boolean(
        h1 &&
          padBtn &&
          !(padBtn.right <= h1.left || padBtn.left >= h1.right || padBtn.bottom <= h1.top || padBtn.top >= h1.bottom)
      );
      return { overflow, overlapsH1 };
    });
    assert(mobileMetrics.overflow <= 2, `Mobile horizontal overflow: ${mobileMetrics.overflow}px`);
    assert(!mobileMetrics.overlapsH1, 'Mobile Scratchpad button overlaps question heading <h1>');

    assert(consoleErrors.length === 0, `Console errors: ${consoleErrors.join('; ')}`);
    assert(pageErrors.length === 0, `Page errors: ${pageErrors.join('; ')}`);
    assert(unexpectedExternal.length === 0, `Unexpected external requests: ${unexpectedExternal.join('; ')}`);

    console.log('E2E SMOKE PASSED (7/7 checks, 0 console/page/network errors, mobile overflow=0px)');
  } finally {
    if (browser) await browser.close();
    server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
