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

function parseCspDirectives(cspContent) {
  const directives = new Map();
  for (const part of String(cspContent ?? '').split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const tokens = trimmed.split(/\s+/);
    const name = tokens[0].toLowerCase();
    assert(!directives.has(name), `Duplicate CSP directive "${name}"`);
    directives.set(name, tokens.slice(1).join(' '));
  }
  return directives;
}

function attachPageGuards(page, baseUrl, label, collectors) {
  page.on('console', (msg) => {
    if (msg.type() === 'error') collectors.consoleErrors.push(`[${label}] ${msg.text()}`);
  });
  page.on('pageerror', (err) => collectors.pageErrors.push(`[${label}] ${String(err)}`));
  page.on('dialog', (dialog) => {
    collectors.unexpectedDialogs.push(`[${label}] ${dialog.type()}: ${dialog.message()}`);
    void dialog.dismiss();
  });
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
      collectors.unexpectedExternal.push(`[${label}] ${u}`);
    }
  });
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
  let desktopContext;
  let traceSaved = false;
  try {
    browser = await chromium.launch(launchOpts);
    desktopContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await desktopContext.tracing.start({ screenshots: true, snapshots: true });
    const page = await desktopContext.newPage();

    const collectors = {
      consoleErrors: [],
      pageErrors: [],
      unexpectedExternal: [],
      unexpectedDialogs: [],
    };
    attachPageGuards(page, baseUrl, 'desktop', collectors);

    await page.addInitScript(() => {
      window.localStorage.setItem('elo_drill_lang_v1', 'en');
    });

    // 1. Production CSP exact directive check (B-16 / NB-21)
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Paste JSON' }).waitFor({ state: 'visible' });
    const cspCount = await page.locator('meta[http-equiv="Content-Security-Policy"]').count();
    assert(cspCount === 1, `Expected exactly 1 CSP meta tag, found ${cspCount}`);
    const csp = await page
      .locator('meta[http-equiv="Content-Security-Policy"]')
      .getAttribute('content');
    const cspMap = parseCspDirectives(csp);
    assert(cspMap.get('default-src') === "'self'", `Unexpected default-src: ${cspMap.get('default-src')}`);
    assert(cspMap.get('script-src') === "'self'", `Unexpected script-src: ${cspMap.get('script-src')}`);
    assert(
      cspMap.get('connect-src') === "'self' https://openrouter.ai",
      `Unexpected connect-src: ${cspMap.get('connect-src')}`
    );
    assert(cspMap.get('object-src') === "'none'", `Unexpected object-src: ${cspMap.get('object-src')}`);
    assert(cspMap.get('base-uri') === "'self'", `Unexpected base-uri: ${cspMap.get('base-uri')}`);
    assert(cspMap.get('form-action') === "'none'", `Unexpected form-action: ${cspMap.get('form-action')}`);

    // 2. Hostile private DeckPack v1 import + 0 XSS execution + visible rendered check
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
          question: 'What does `*p++` yield? <script>window.__xss=3</script> "><svg/onload=window.__xss=7>',
          codeSnippet: 'int x = *p++; /* </pre><script>window.__xss=4</script> */',
          options: [
            'Old value then moves p',
            'New value <img src=x onerror=window.__xss=5>',
            'Increments *p',
            'Undefined behavior',
          ],
          correctIndices: [0],
          explanation: 'Postfix ++ advances p after returning old value. <svg/onload=window.__xss=8>',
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
    await page.getByRole('button', { name: 'Submit' }).waitFor({ state: 'visible' });

    const renderedTextAfterImport = await page.locator('body').innerText();
    assert(
      renderedTextAfterImport.includes('Pointers <img src=x onerror=window.__xss=2>'),
      'Hostile topic text was not visibly rendered as escaped text after import'
    );
    assert((await page.evaluate(() => window.__xss ?? null)) === null, 'XSS payload executed on import');

    // 3. Redemption + mnemonic + exam_sim suppression
    assert((await page.locator('[data-testid="post-answer-mnemonic"]').count()) === 0, 'Mnemonic leaked pre-submit');
    assert((await page.locator('[data-testid="redemption-callout"]').count()) === 0, 'Redemption leaked pre-submit');

    // Non-rushed answer requires >= 2.5s active elapsed time by design
    await page.waitForTimeout(2600);
    await page
      .locator('button', { hasText: 'Increments *p' })
      .or(page.locator('button', { hasText: '*++p' }))
      .first()
      .click();
    await page.getByRole('button', { name: 'Submit' }).click();
    await page.locator('[data-testid="post-answer-mnemonic"]').waitFor({ state: 'visible' });

    assert((await page.locator('[data-testid="post-answer-mnemonic"]').count()) === 1, 'Expected post-answer mnemonic');
    assert((await page.locator('[data-testid="redemption-callout"]').count()) === 0, 'Redemption shown on wrong answer');
    assert((await page.evaluate(() => window.__xss ?? null)) === null, 'XSS executed after submit');

    await page.getByRole('button', { name: 'Next Question' }).click();
    await page.getByRole('button', { name: 'Submit' }).waitFor({ state: 'visible' });
    await page.waitForTimeout(2700);
    assert((await page.locator('[data-testid="redemption-callout"]').count()) === 0, 'Redemption leaked pre-submit on twin');

    await page
      .locator('button', { hasText: 'Old value then moves p' })
      .or(page.locator('button', { hasText: '(*p)++' }))
      .first()
      .click();
    await page.getByRole('button', { name: 'Submit' }).click();
    await page.locator('[data-testid="redemption-callout"]').waitFor({ state: 'visible' });

    assert((await page.locator('[data-testid="redemption-callout"]').count()) === 1, 'Missing Redemption on twin recovery');
    const redemptionText = await page.locator('[data-testid="redemption-callout"]').innerText();
    assert(!redemptionText.toLowerCase().includes('master'), `Redemption claimed mastery: ${redemptionText}`);

    // exam_sim disables both Redemption & Mnemonic
    await page.getByRole('button', { name: 'Mock /20' }).click();
    await page.getByRole('button', { name: 'Submit' }).waitFor({ state: 'visible' });
    await page.waitForTimeout(2700);
    await page
      .locator('button', { hasText: 'Old value then moves p' })
      .or(page.locator('button', { hasText: '(*p)++' }))
      .first()
      .click();
    await page.getByRole('button', { name: 'Submit' }).click();
    await page.getByRole('button', { name: 'Next Question' }).waitFor({ state: 'visible' });
    assert((await page.locator('[data-testid="redemption-callout"]').count()) === 0, 'Redemption not disabled in exam_sim');
    assert((await page.locator('[data-testid="post-answer-mnemonic"]').count()) === 0, 'Mnemonic not disabled in exam_sim');

    // 4. Saved Decks private badge & calibration blocked on private deck
    await page.getByRole('button', { name: 'Main Menu' }).click();
    await page.locator('button', { hasText: 'Saved (' }).waitFor({ state: 'visible' });
    await page.locator('button', { hasText: 'Saved (' }).click();
    await page.locator('text=Private · Not shareable').first().waitFor({ state: 'visible' });
    assert((await page.locator('text=Private · Not shareable').count()) >= 1, 'Missing Private badge');
    assert((await page.locator('text=Local Private Backup').count()) >= 1, 'Missing Local Private Backup button');

    await page.getByRole('button', { name: 'Calibration' }).click();
    await page.getByRole('button', { name: 'Continue to Step 2' }).click();
    await page.getByRole('button', { name: 'Enable Calibration (ON)' }).click();
    await page.locator('text=shareable: false').first().waitFor({ state: 'visible' });
    assert((await page.locator('text=shareable: false').count()) >= 1, 'Private deck was not blocked from calibration');
    await page.getByRole('button', { name: 'Close' }).click();

    // 5. Community 182Q pool Calibration opt-in + exact payload preview + OFF toggle
    await page.getByRole('button', { name: 'Community' }).click();
    const seCard = page
      .locator('div')
      .filter({ hasText: 'Software Engineering' })
      .filter({ has: page.getByRole('button', { name: 'Load', exact: true }) })
      .last();
    await seCard.getByRole('button', { name: 'Load', exact: true }).waitFor({ state: 'visible' });
    await seCard.getByRole('button', { name: 'Load', exact: true }).click();
    await page.locator('button', { hasText: 'Calibration: ON' }).waitFor({ state: 'visible' });

    assert((await page.locator('button', { hasText: 'Calibration: ON' }).count()) === 1, 'Missing Calibration: ON pill');
    await page.locator('button', { hasText: 'Calibration: ON' }).click();
    await page.getByRole('button', { name: 'Show exact payload' }).click();
    await page.locator('text=CalibrationBlockV1').first().waitFor({ state: 'visible' });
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
    await page.goto(`${baseUrl}?code=or_e2e_code&or_state=st_e2e_ok`, { waitUntil: 'domcontentloaded' });
    await page.locator('[data-testid="byo-uncapped-warning"]').waitFor({ state: 'visible' });

    assert(!page.url().includes('code=') && !page.url().includes('or_state='), `PKCE URL not stripped: ${page.url()}`);
    const storageCheck = await page.evaluate((secret) => ({
      pkceLeftover: window.sessionStorage.getItem('elo_drill_or_pkce_v1'),
      inSession: JSON.stringify(window.sessionStorage).includes(secret),
      inLocal: JSON.stringify(window.localStorage).includes(secret),
    }), fakeKey);
    assert(storageCheck.pkceLeftover === null, 'PKCE verifier left in sessionStorage');
    assert(!storageCheck.inSession && !storageCheck.inLocal, 'BYO key leaked to Web Storage');
    assert((await page.locator('[data-testid="byo-uncapped-warning"]').count()) === 1, 'Missing uncapped key warning');

    // Reload MUST wipe RAM-only key (not persisted in Web Storage or IndexedDB)
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Main Menu' }).waitFor({ state: 'visible' });
    await page.getByRole('button', { name: 'Main Menu' }).click();
    await page.getByRole('button', { name: 'BYO API' }).waitFor({ state: 'visible' });
    await page.getByRole('button', { name: 'BYO API' }).click();
    await page.getByRole('button', { name: 'Connect OpenRouter (PKCE)' }).waitFor({ state: 'visible' });
    assert(
      (await page.locator('[data-testid="byo-uncapped-warning"]').count()) === 0,
      'RAM-only BYO key survived page reload!'
    );

    // 7. Real XSS DOM + execution check with bypassCSP: true (B-16)
    const noCspContext = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      bypassCSP: true,
    });
    const noCspPage = await noCspContext.newPage();
    attachPageGuards(noCspPage, baseUrl, 'bypass-csp', collectors);
    await noCspPage.addInitScript(() => {
      window.localStorage.setItem('elo_drill_lang_v1', 'en');
    });
    await noCspPage.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await noCspPage.getByRole('button', { name: 'Paste JSON' }).waitFor({ state: 'visible' });
    await noCspPage.getByRole('button', { name: 'Paste JSON' }).click();
    await noCspPage.locator('textarea').first().fill(JSON.stringify(privateDeck));
    await noCspPage.getByRole('button', { name: 'Import Deck' }).click();
    await noCspPage.getByRole('button', { name: 'Submit' }).waitFor({ state: 'visible' });
    await noCspPage
      .locator('button', { hasText: 'Old value then moves p' })
      .or(noCspPage.locator('button', { hasText: '(*p)++' }))
      .first()
      .click();
    await noCspPage.getByRole('button', { name: 'Submit' }).click();
    await noCspPage.locator('[data-testid="post-answer-mnemonic"]').waitFor({ state: 'visible' });

    const domXssCheck = await noCspPage.evaluate(() => ({
      xssGlobal: window.__xss ?? null,
      dangerousNodes: document.querySelectorAll(
        'script:not([src]), iframe, object, embed, img[src="x"], svg[onload]'
      ).length,
      bodyTextHasEscapedTopic: document.body.innerText.includes('<img src=x onerror=window.__xss=2>'),
    }));
    assert(domXssCheck.xssGlobal === null, 'XSS executed with bypassCSP: true');
    assert(
      domXssCheck.dangerousNodes === 0,
      `Found ${domXssCheck.dangerousNodes} dangerous DOM node(s) with bypassCSP: true`
    );
    assert(domXssCheck.bodyTextHasEscapedTopic, 'Hostile text missing in bypassCSP DOM check');
    await noCspContext.close();

    // 8. Dedicated mobile viewport context (390x844, isMobile, hasTouch): 0 horizontal overflow & no Scratchpad overlap
    const mobileContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    const mobilePage = await mobileContext.newPage();
    attachPageGuards(mobilePage, baseUrl, 'mobile', collectors);
    await mobilePage.goto(`${baseUrl}?pool=unistra-l2-c-systemes-fr`, { waitUntil: 'domcontentloaded' });
    await mobilePage.locator('h1').first().waitFor({ state: 'visible' });
    await mobilePage.locator('[data-testid="scratchpad-toggle"]').waitFor({ state: 'visible' });
    await mobilePage.evaluate(() => document.fonts.ready);

    const mobileMetrics = await mobilePage.evaluate(() => {
      const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      const h1 = document.querySelector('h1')?.getBoundingClientRect();
      const padBtn = document.querySelector('[data-testid="scratchpad-toggle"]')?.getBoundingClientRect();
      const h1Visible = Boolean(h1 && h1.width > 0 && h1.height > 0);
      const padVisible = Boolean(padBtn && padBtn.width > 0 && padBtn.height > 0);
      const overlapsH1 = Boolean(
        h1Visible &&
          padVisible &&
          !(padBtn.right <= h1.left || padBtn.left >= h1.right || padBtn.bottom <= h1.top || padBtn.top >= h1.bottom)
      );
      return { overflow, h1Visible, padVisible, overlapsH1 };
    });
    assert(mobileMetrics.h1Visible, 'Mobile question heading <h1> not visible');
    assert(mobileMetrics.padVisible, 'Mobile Scratchpad toggle button not visible');
    assert(mobileMetrics.overflow <= 2, `Mobile horizontal overflow: ${mobileMetrics.overflow}px`);
    assert(!mobileMetrics.overlapsH1, 'Mobile Scratchpad button overlaps question heading <h1>');
    await mobileContext.close();

    assert(collectors.unexpectedDialogs.length === 0, `Unexpected dialogs: ${collectors.unexpectedDialogs.join('; ')}`);
    assert(collectors.consoleErrors.length === 0, `Console errors: ${collectors.consoleErrors.join('; ')}`);
    assert(collectors.pageErrors.length === 0, `Page errors: ${collectors.pageErrors.join('; ')}`);
    assert(
      collectors.unexpectedExternal.length === 0,
      `Unexpected external requests: ${collectors.unexpectedExternal.join('; ')}`
    );

    await desktopContext.tracing.stop();
    traceSaved = true;
    console.log('E2E SMOKE PASSED (8/8 checks incl. bypassCSP XSS + mobile touch, 0 errors/dialogs/leaks)');
  } catch (err) {
    if (desktopContext && !traceSaved) {
      const traceDir = path.join(REPO_ROOT, 'test-results');
      fs.mkdirSync(traceDir, { recursive: true });
      const tracePath = path.join(traceDir, 'e2e-failure-trace.zip');
      try {
        await desktopContext.tracing.stop({ path: tracePath });
        console.error(`Saved Playwright failure trace to ${tracePath}`);
      } catch {
        // Ignore tracing stop errors
      }
    }
    throw err;
  } finally {
    if (browser) await browser.close();
    server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
