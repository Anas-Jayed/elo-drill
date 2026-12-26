/**
 * Milestone 4 — OpenRouter PKCE BYO-API Security & Spend Guardrail Tests (Opus Round 4).
 *
 * Verifies every binding requirement:
 *  1. PKCE S256 redirect prefills 1-day expiry + 1.6× spend cap, stores ONLY verifier/state in sessionStorage.
 *  2. Callback immediately deletes sessionStorage verifier/state, strips `code` & `or_state` from URL,
 *     validates CSRF state, exchanges key into RAM ONLY (never storage), inspects `/api/v1/key`,
 *     and sets `isUncapped: true` when `limit === null`.
 *  3. Unknown-price models (missing, NaN, negative) are hard-blocked; `/api/v1/models` filters them out.
 *  4. Pre-call worst-case budget reservation (`inputEst * prompt + max_tokens * completion`) blocks calls
 *     before sending when cap would be exceeded.
 *  5. Explicit `max_tokens` sent on every call; ZERO tools/web search sent; hardcoded OpenRouter endpoint.
 *  6. Concurrency strictly <= 2, total calls capped, and Web Lock blocks duplicate tabs.
 *  7. Max 1 retry on 429/503; NEVER auto-retries timeouts (`AbortError`) to prevent double billing.
 *  8. IndexedDB draft sanitizer strips any stray secret/key properties.
 *  9. Output passes `parseQuestionsJson` + `lintParsedPool` and never controls URLs/models/budgets.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { sanitizeDraftForStorage } from '../src/utils/byoDraftStore';
import {
  BudgetReservationLedger,
  BYO_KEY_EXPIRY_MS,
  BYO_MAX_CONCURRENCY,
  BYO_MAX_TOKENS_CAP,
  BYO_MIN_TOKENS_FLOOR,
  clearInMemoryOpenRouterKey,
  completeOpenRouterPkceCallback,
  computeBoundedMaxTokens,
  computePrefilledSpendCapUsd,
  computeWorstCaseCallUsd,
  CURATED_OPENROUTER_MODELS,
  estimateConservativeInputTokensFromText,
  fetchVerifiedPricedModels,
  getInMemoryKeyInfo,
  getInMemoryOpenRouterKey,
  OPENROUTER_CHAT_URL,
  OPENROUTER_EXCHANGE_URL,
  OPENROUTER_KEY_INFO_URL,
  PKCE_MAX_AGE_MS,
  PKCE_SESSION_KEY,
  prepareOpenRouterPkceRedirect,
  resetSessionSpendLedgers,
  runByoGeneration,
  sha256Base64Url,
  stripPkceParamsFromUrl,
  validateModelPricing,
  withByoWebLock,
  type PricedModel,
  type StorageLike,
  type WebLocksLike,
} from '../src/utils/openRouterByo';

function createMemoryStorage(): StorageLike & { dump(): Record<string, string> } {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
    dump: () => Object.fromEntries(map.entries()),
  };
}

function makeValidQuestionJson(idPrefix: string): string {
  return JSON.stringify([
    {
      id: `${idPrefix}-a`,
      conceptId: `${idPrefix}-c`,
      topic: 'Pointers',
      elo: 1200,
      isMultiSelect: false,
      question: 'What does `*p++` yield?',
      codeSnippet: null,
      options: ['Old element then moves p', 'New element', 'Increments *p', 'Compile error'],
      correctIndices: [0],
      explanation: 'Postfix ++ returns the old pointer before advancing.',
    },
    {
      id: `${idPrefix}-b`,
      conceptId: `${idPrefix}-c`,
      topic: 'Pointers',
      elo: 1240,
      isMultiSelect: false,
      question: 'What does `(*p)++` change?',
      codeSnippet: null,
      options: ['Pointed-to value', 'Pointer address', 'Array length', 'Nothing'],
      correctIndices: [0],
      explanation: 'Parentheses bind * before ++ so the value is incremented.',
    },
  ]);
}

test('PKCE redirect: prefills 1.6x cap & 1-day expiry, stores ONLY verifier/state transiently', async () => {
  const storage = createMemoryStorage();
  const nowMs = Date.parse('2026-12-25T20:00:00.000Z');
  const estUsd = 0.50;
  const { authUrl, prefillCapUsd, expiresAtIso } = await prepareOpenRouterPkceRedirect({
    currentHref: 'https://jayed.is-a.dev/elo-drill/?pool=old#hash',
    estimatedUsd: estUsd,
    storage,
    nowMs,
  });

  assert.equal(prefillCapUsd, computePrefilledSpendCapUsd(estUsd));
  assert.equal(prefillCapUsd, 0.8);
  assert.equal(expiresAtIso, new Date(nowMs + BYO_KEY_EXPIRY_MS).toISOString());

  const url = new URL(authUrl);
  assert.equal(url.origin, 'https://openrouter.ai');
  assert.equal(url.pathname, '/auth');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('limit'), '0.80');
  assert.equal(url.searchParams.get('expires_at'), expiresAtIso);

  const cbUrl = new URL(url.searchParams.get('callback_url')!);
  assert.equal(cbUrl.origin, 'https://jayed.is-a.dev');
  assert.equal(cbUrl.pathname, '/elo-drill/');
  assert.equal(cbUrl.searchParams.get('pool'), null);
  assert.ok(cbUrl.searchParams.get('or_state'));

  const stored = JSON.parse(storage.getItem(PKCE_SESSION_KEY)!);
  assert.equal(stored.state, cbUrl.searchParams.get('or_state'));
  assert.equal(await sha256Base64Url(stored.verifier), url.searchParams.get('code_challenge'));
  assert.equal('key' in stored, false);
});

test('PKCE callback: wipes sessionStorage, strips URL, stores key in RAM ONLY, and flags limit === null loudly', async () => {
  clearInMemoryOpenRouterKey();
  const storage = createMemoryStorage();
  const { authUrl } = await prepareOpenRouterPkceRedirect({
    currentHref: 'https://jayed.is-a.dev/elo-drill/',
    estimatedUsd: 0.4,
    storage,
  });
  const cbUrl = new URL(new URL(authUrl).searchParams.get('callback_url')!);
  const state = cbUrl.searchParams.get('or_state')!;
  const fakeKey = 'sk-or-v1-secret-ram-only-key-123456';

  let replacedUrl = '';
  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const target = String(input);
    if (target === OPENROUTER_EXCHANGE_URL) {
      assert.equal(init?.method, 'POST');
      const body = JSON.parse(String(init?.body));
      assert.equal(body.code, 'auth_code_999');
      assert.equal(body.code_challenge_method, 'S256');
      assert.ok(typeof body.code_verifier === 'string' && body.code_verifier.length > 20);
      return new Response(JSON.stringify({ key: fakeKey }), { status: 200 });
    }
    if (target === OPENROUTER_KEY_INFO_URL) {
      // Simulate user clearing spending limit on OpenRouter -> limit: null
      return new Response(
        JSON.stringify({
          data: { limit: null, limit_remaining: null, usage: 0, expires_at: null },
        }),
        { status: 200 }
      );
    }
    throw new Error(`Unexpected fetch: ${target}`);
  }) as typeof fetch;

  const res = await completeOpenRouterPkceCallback({
    search: `?code=auth_code_999&or_state=${encodeURIComponent(state)}&keep=1`,
    href: `https://jayed.is-a.dev/elo-drill/?code=auth_code_999&or_state=${encodeURIComponent(state)}&keep=1`,
    storage,
    replaceUrl: (u) => {
      replacedUrl = u;
    },
    fetchImpl: mockFetch,
  });

  assert.equal(res.status, 'connected');
  if (res.status === 'connected') {
    assert.equal(res.keyInfo.limit, null);
    assert.equal(res.keyInfo.isUncapped, true, 'must flag uncapped key loudly');
  }
  // Key lives ONLY in RAM, NEVER in storage or URL
  assert.equal(getInMemoryOpenRouterKey(), fakeKey);
  assert.equal(getInMemoryKeyInfo()?.isUncapped, true);
  assert.equal(storage.getItem(PKCE_SESSION_KEY), null, 'verifier/state must be deleted immediately');
  assert.equal(JSON.stringify(storage.dump()).includes(fakeKey), false);
  assert.equal(replacedUrl, 'https://jayed.is-a.dev/elo-drill/?keep=1');
  assert.equal(stripPkceParamsFromUrl('https://x.test/?code=a&or_state=b'), 'https://x.test/');

  // State mismatch must be rejected AND still wipe sessionStorage
  clearInMemoryOpenRouterKey();
  storage.setItem(
    PKCE_SESSION_KEY,
    JSON.stringify({ verifier: 'v', state: 'expected', createdAtMs: Date.now() })
  );
  const badRes = await completeOpenRouterPkceCallback({
    search: '?code=c&or_state=wrong',
    href: 'https://jayed.is-a.dev/elo-drill/?code=c&or_state=wrong',
    storage,
    fetchImpl: mockFetch,
  });
  assert.equal(badRes.status, 'error');
  assert.equal(storage.getItem(PKCE_SESSION_KEY), null);
  assert.equal(getInMemoryOpenRouterKey(), null);
});

test('Pricing guardrails: blocks unknown/negative-priced models and enforces pre-call worst-case budget reservation', async () => {
  const unknownModel = {
    id: 'mystery/model',
    label: 'Mystery',
    promptUsdPerToken: Number.NaN,
    completionUsdPerToken: 0.00001,
    priceSource: 'curated-estimate',
  } as PricedModel;
  assert.equal(validateModelPricing(unknownModel), false);

  const negModel = {
    ...CURATED_OPENROUTER_MODELS[0],
    promptUsdPerToken: -1,
  };
  assert.equal(validateModelPricing(negModel), false);

  // Live model parser strips models with missing, null, NaN, or negative (-1) pricing
  const mockModelsFetch = (async () =>
    new Response(
      JSON.stringify({
        data: [
          { id: 'good/model', name: 'Good', pricing: { prompt: '0.000001', completion: '0.000002' } },
          { id: 'bad/null', name: 'BadNull', pricing: { prompt: null, completion: '0.000002' } },
          { id: 'bad/neg', name: 'BadNeg', pricing: { prompt: '-1', completion: '0.000002' } },
          { id: 'bad/missing', name: 'BadMissing' },
        ],
      }),
      { status: 200 }
    )) as typeof fetch;

  const verified = await fetchVerifiedPricedModels(mockModelsFetch);
  assert.equal(verified.length, 1);
  assert.equal(verified[0].id, 'good/model');

  // runByoGeneration blocks unknown-price model BEFORE any network call
  let fetchCalled = false;
  const blocked = await runByoGeneration({
    apiKey: 'sk-or-v1-testkey1234',
    model: unknownModel,
    authoringPrompt: 'Generate MCQs',
    sourceText: 'Detailed course material on C pointers and memory layout in C17.',
    totalQuestions: 4,
    budgetCapUsd: 1.0,
    fetchImpl: (async () => {
      fetchCalled = true;
      return new Response('', { status: 200 });
    }) as typeof fetch,
    locksImpl: null,
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.errorCode, 'UNKNOWN_MODEL_PRICE');
  assert.equal(fetchCalled, false);

  // Worst-case budget reservation stops before sending when cap is too tight
  const expensiveModel: PricedModel = {
    id: 'expensive/model',
    label: 'Expensive',
    promptUsdPerToken: 0.0001,
    completionUsdPerToken: 0.001,
    priceSource: 'curated-estimate',
  };
  const maxTok = computeBoundedMaxTokens(4);
  assert.ok(maxTok >= BYO_MIN_TOKENS_FLOOR && maxTok <= BYO_MAX_TOKENS_CAP);
  const worst = computeWorstCaseCallUsd({ promptChars: 1000, maxTokens: maxTok, model: expensiveModel });
  assert.ok(worst > 1.0);

  const ledger = new BudgetReservationLedger(0.5);
  const r = ledger.reserve('c1', worst);
  assert.equal(r.allowed, false);

  const budgetStop = await runByoGeneration({
    apiKey: 'sk-or-v1-testkey1234',
    model: expensiveModel,
    authoringPrompt: 'Generate MCQs',
    sourceText: 'Detailed course material on C pointers and memory layout in C17.',
    totalQuestions: 4,
    budgetCapUsd: 0.5,
    fetchImpl: (async () => {
      fetchCalled = true;
      return new Response('', { status: 200 });
    }) as typeof fetch,
    locksImpl: null,
  });
  assert.equal(budgetStop.ok, false);
  assert.equal(budgetStop.errorCode, 'BUDGET_CAP_EXCEEDED');
  assert.equal(fetchCalled, false);
});

test('Execution guardrails: concurrency <= 2, Web Lock duplicate-tab guard, max 1 retry on 429/503, NEVER auto-retry timeout, zero tools', async () => {
  const cheapModel: PricedModel = {
    id: 'cheap/model',
    label: 'Cheap',
    promptUsdPerToken: 0.0000001,
    completionUsdPerToken: 0.0000002,
    priceSource: 'openrouter-live',
  };

  // 1. Web Lock busy -> immediate abort without network calls
  let netHits = 0;
  const busyLocks: WebLocksLike = {
    async request(_name, opts, cb) {
      assert.equal(opts.ifAvailable, true);
      return cb(null);
    },
  };
  const lockedRes = await runByoGeneration({
    apiKey: 'sk-or-v1-testkey1234',
    model: cheapModel,
    authoringPrompt: 'Generate MCQs',
    sourceText: 'Course notes on POSIX pipes, file descriptors, and fork/exec semantics.',
    totalQuestions: 10,
    budgetCapUsd: 1.0,
    locksImpl: busyLocks,
    fetchImpl: (async () => {
      netHits += 1;
      return new Response('', { status: 200 });
    }) as typeof fetch,
  });
  assert.equal(lockedRes.ok, false);
  assert.equal(lockedRes.errorCode, 'LOCKED_IN_ANOTHER_TAB');
  assert.equal(netHits, 0);

  // 2. Concurrency cap <= 2 + explicit max_tokens + NO tools + 1 retry on 429
  let inFlight = 0;
  let peakInFlight = 0;
  let callCounter = 0;
  let retried429Once = false;

  const concurrentFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(String(input), OPENROUTER_CHAT_URL);
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, cheapModel.id);
    assert.ok(typeof body.max_tokens === 'number' && body.max_tokens >= BYO_MIN_TOKENS_FLOOR);
    assert.equal('tools' in body, false, 'NO tools allowed in BYO requests');
    assert.equal('plugins' in body, false, 'NO web plugins allowed in BYO requests');

    inFlight += 1;
    peakInFlight = Math.max(peakInFlight, inFlight);
    const myNum = ++callCounter;
    await new Promise((r) => setTimeout(r, 15));
    inFlight -= 1;

    if (myNum === 1 && !retried429Once) {
      retried429Once = true;
      return new Response('rate limited', { status: 429 });
    }

    return new Response(
      JSON.stringify({
        choices: [{ message: { content: makeValidQuestionJson(`b${myNum}`) } }],
        usage: { prompt_tokens: 100, completion_tokens: 200 },
      }),
      { status: 200 }
    );
  }) as typeof fetch;

  const runOk = await runByoGeneration({
    apiKey: 'sk-or-v1-testkey1234',
    model: cheapModel,
    authoringPrompt: 'Generate MCQs',
    sourceText: 'A'.repeat(400) + '\n' + 'B'.repeat(400) + '\n' + 'C'.repeat(400),
    totalQuestions: 30, // 3 batches
    budgetCapUsd: 1.0,
    concurrency: 10, // Requesting 10 MUST still clamp to <= 2!
    retryDelayMs: 5,
    locksImpl: null,
    fetchImpl: concurrentFetch,
  });

  assert.equal(runOk.ok, true);
  assert.ok(peakInFlight <= BYO_MAX_CONCURRENCY, `peak concurrency ${peakInFlight} exceeded 2`);
  assert.equal(retried429Once, true);
  assert.equal(runOk.callsAttempted, 4); // 3 batches + 1 retry on 429
  assert.equal(runOk.questions.length, 6);

  // 3. Timeout MUST NEVER auto-retry (request may already have been billed!)
  let timeoutCalls = 0;
  const timeoutFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    timeoutCalls += 1;
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(new DOMException('Aborted', 'AbortError'));
      });
    });
  }) as typeof fetch;

  const timedOutRes = await runByoGeneration({
    apiKey: 'sk-or-v1-testkey1234',
    model: cheapModel,
    authoringPrompt: 'Generate MCQs',
    sourceText: 'Course notes on virtual memory paging and TLB lookups in Linux.',
    totalQuestions: 4,
    budgetCapUsd: 1.0,
    timeoutMs: 20,
    retryDelayMs: 5,
    locksImpl: null,
    fetchImpl: timeoutFetch,
  });
  assert.equal(timedOutRes.ok, false);
  assert.equal(timeoutCalls, 1, 'timeout MUST NOT auto-retry');
  assert.ok(timedOutRes.warnings.some((w) => /timed out/i.test(w)));
});

test('IndexedDB draft sanitizer never persists stray apiKey or secret properties', () => {
  const dirty = {
    id: 'd1',
    updatedAtMs: 123,
    title: 'Pointers',
    modelId: 'google/gemini-2.5-flash',
    questions: [],
    warnings: [],
    estimatedSpendUsd: 0.01,
    apiKey: 'sk-or-v1-MUST-NOT-PERSIST',
    token: 'secret',
  } as unknown as Parameters<typeof sanitizeDraftForStorage>[0];

  const clean = sanitizeDraftForStorage(dirty);
  assert.equal('apiKey' in clean, false);
  assert.equal('token' in clean, false);
  assert.equal(JSON.stringify(clean).includes('sk-or-v1'), false);
});

test('B-14 hardening: empty price rejection, UTF-8 token estimate, nano-USD ledger duplicate-ID & session persistence, retry 503 reservation, missing usage.cost worst-case, PKCE expiry/epoch/storage-throw/unknown-limit blocking', async () => {
  resetSessionSpendLedgers();
  clearInMemoryOpenRouterKey();

  // 1. Empty/whitespace/boolean pricing strings MUST be rejected (Number("") === 0 trap!)
  const trickyModelsFetch = (async () =>
    new Response(
      JSON.stringify({
        data: [
          { id: 'empty/str', name: 'Empty', pricing: { prompt: '', completion: '0.000001' } },
          { id: 'ws/str', name: 'Whitespace', pricing: { prompt: '   ', completion: '0.000001' } },
          { id: 'bool/val', name: 'Bool', pricing: { prompt: false, completion: '0.000001' } },
          { id: 'valid/free', name: 'Zero', pricing: { prompt: '0', completion: '0' } },
        ],
      }),
      { status: 200 }
    )) as typeof fetch;
  const verifiedModels = await fetchVerifiedPricedModels(trickyModelsFetch);
  assert.deepEqual(
    verifiedModels.map((m) => m.id),
    ['valid/free']
  );

  // 2. UTF-8 conservative token estimation accounts for multi-byte non-ASCII text
  const asciiEst = estimateConservativeInputTokensFromText('a'.repeat(100));
  const cjkEst = estimateConservativeInputTokensFromText('漢'.repeat(100));
  assert.ok(cjkEst > asciiEst, 'multi-byte UTF-8 text must estimate more input tokens than ASCII');

  // 3. BudgetReservationLedger: integer nano-USD, rejects duplicate active callId
  const ledger = new BudgetReservationLedger(0.01);
  assert.equal(ledger.reserve('dup-1', 0.004).allowed, true);
  assert.equal(ledger.reserve('dup-1', 0.001).allowed, false, 'duplicate active callId must be rejected');
  ledger.settle('dup-1', 0.004);
  assert.equal(ledger.reserve('dup-2', 0.006).allowed, true);
  assert.equal(ledger.reserve('dup-3', 0.000001).allowed, false);
  ledger.settle('dup-2', 0.006);
  assert.equal(ledger.remainingUsd, 0);

  // 4. Per-attempt retry reservation: 503 settles worst-case and blocks retry if budget lacks 2nd worst-case
  const pricedModel: PricedModel = {
    id: 'test/priced',
    label: 'Priced',
    promptUsdPerToken: 0.000001,
    completionUsdPerToken: 0.00001,
    priceSource: 'openrouter-live',
  };
  const singleWorst = computeWorstCaseCallUsd({
    promptText: 'x'.repeat(500),
    maxTokens: computeBoundedMaxTokens(4),
    model: pricedModel,
  });
  let hits503 = 0;
  const res503 = await runByoGeneration({
    apiKey: 'sk-or-v1-retry-503-budget-key',
    model: pricedModel,
    authoringPrompt: 'Generate MCQs',
    sourceText: 'Course notes on OS virtual memory paging and hardware TLB shootdowns.',
    totalQuestions: 4,
    budgetCapUsd: singleWorst * 1.5, // enough for 1 attempt, NOT 2!
    retryDelayMs: 1,
    locksImpl: null,
    fetchImpl: (async () => {
      hits503 += 1;
      return new Response('unavailable', { status: 503 });
    }) as typeof fetch,
  });
  assert.equal(res503.ok, false);
  assert.equal(hits503, 1, '503 retry must be blocked when budget cannot cover 2nd worst-case attempt');
  assert.ok(res503.spentUsd >= singleWorst * 0.9, '503 must settle conservatively at worst-case');

  // 5. Missing usage.cost on 200 OK settles at worst-case (NOT listPrice * prompt_tokens),
  //    AND sequential runs with the same key accumulate spend in the shared session ledger!
  const sessionKey = 'sk-or-v1-session-accum-key-999';
  const okNoCostFetch = (async () =>
    new Response(
      JSON.stringify({
        choices: [{ message: { content: makeValidQuestionJson('nocost') } }],
        usage: { prompt_tokens: 10, completion_tokens: 10 }, // intentionally NO `cost` field!
      }),
      { status: 200 }
    )) as typeof fetch;

  const run1 = await runByoGeneration({
    apiKey: sessionKey,
    model: pricedModel,
    authoringPrompt: 'Generate MCQs',
    sourceText: 'Course notes on TCP congestion control, AIMD, and slow start.',
    totalQuestions: 4,
    budgetCapUsd: singleWorst * 1.5,
    locksImpl: null,
    fetchImpl: okNoCostFetch,
  });
  assert.equal(run1.ok, true);
  assert.ok(run1.spentUsd >= singleWorst * 0.9, 'omitted usage.cost must settle at worst-case');

  // Second sequential click with the SAME key & cap must be blocked by accumulated session spend!
  let run2Hits = 0;
  const run2 = await runByoGeneration({
    apiKey: sessionKey,
    model: pricedModel,
    authoringPrompt: 'Generate MCQs',
    sourceText: 'Course notes on TCP congestion control, AIMD, and slow start.',
    totalQuestions: 4,
    budgetCapUsd: singleWorst * 1.5,
    locksImpl: null,
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      run2Hits += 1;
      return okNoCostFetch(input, init);
    }) as typeof fetch,
  });
  assert.equal(run2.ok, false);
  assert.equal(run2.errorCode, 'BUDGET_CAP_EXCEEDED');
  assert.equal(run2Hits, 0);

  // 6. PKCE expiry (>10 min), storage removeItem throw, disconnect epoch race, and unknown key limit blocking
  const storage = createMemoryStorage();
  const now = Date.now();
  storage.setItem(
    PKCE_SESSION_KEY,
    JSON.stringify({ verifier: 'v123', state: 'st_old', createdAtMs: now - PKCE_MAX_AGE_MS - 1000 })
  );
  const expiredRes = await completeOpenRouterPkceCallback({
    search: '?code=c1&or_state=st_old',
    href: 'https://jayed.is-a.dev/elo-drill/?code=c1&or_state=st_old',
    storage,
    nowMs: now,
  });
  assert.equal(expiredRes.status, 'error');
  assert.match(expiredRes.message, /expired/i);

  // Storage removeItem throwing aborts BEFORE network exchange
  let exchangeCalledOnThrow = false;
  const throwingStorage: StorageLike = {
    getItem: () => JSON.stringify({ verifier: 'v123', state: 'st_throw', createdAtMs: now }),
    setItem: () => {},
    removeItem: () => {
      throw new Error('QuotaExceeded / SecurityError');
    },
  };
  const throwRes = await completeOpenRouterPkceCallback({
    search: '?code=c1&or_state=st_throw',
    href: 'https://jayed.is-a.dev/elo-drill/?code=c1&or_state=st_throw',
    storage: throwingStorage,
    nowMs: now,
    fetchImpl: (async () => {
      exchangeCalledOnThrow = true;
      return new Response('{}', { status: 200 });
    }) as typeof fetch,
  });
  assert.equal(throwRes.status, 'error');
  assert.equal(exchangeCalledOnThrow, false);

  // Disconnect epoch guard: calling clearInMemoryOpenRouterKey() while exchange is in flight aborts storing the key
  clearInMemoryOpenRouterKey();
  storage.setItem(
    PKCE_SESSION_KEY,
    JSON.stringify({ verifier: 'v123', state: 'st_race', createdAtMs: now })
  );
  const raceRes = await completeOpenRouterPkceCallback({
    search: '?code=c1&or_state=st_race',
    href: 'https://jayed.is-a.dev/elo-drill/?code=c1&or_state=st_race',
    storage,
    nowMs: now,
    fetchImpl: (async (input: RequestInfo | URL) => {
      if (String(input) === OPENROUTER_EXCHANGE_URL) {
        clearInMemoryOpenRouterKey(); // User clicked Disconnect mid-flight!
        return new Response(JSON.stringify({ key: 'sk-or-v1-should-not-stick-999' }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ data: { limit: 1, limit_remaining: 1, usage: 0, expires_at: null } }),
        { status: 200 }
      );
    }) as typeof fetch,
  });
  assert.equal(raceRes.status, 'error');
  assert.equal(getInMemoryOpenRouterKey(), null);

  // /api/v1/key failure marks limitStatus: 'unknown' AND blocks runByoGeneration!
  clearInMemoryOpenRouterKey();
  storage.setItem(
    PKCE_SESSION_KEY,
    JSON.stringify({ verifier: 'v123', state: 'st_unk', createdAtMs: now })
  );
  const unkRes = await completeOpenRouterPkceCallback({
    search: '?code=c1&or_state=st_unk',
    href: 'https://jayed.is-a.dev/elo-drill/?code=c1&or_state=st_unk',
    storage,
    nowMs: now,
    fetchImpl: (async (input: RequestInfo | URL) => {
      if (String(input) === OPENROUTER_EXCHANGE_URL) {
        return new Response(JSON.stringify({ key: 'sk-or-v1-unknown-limit-key-123' }), { status: 200 });
      }
      return new Response('server error', { status: 500 });
    }) as typeof fetch,
  });
  assert.equal(unkRes.status, 'connected');
  if (unkRes.status === 'connected') {
    assert.equal(unkRes.keyInfo.limitStatus, 'unknown');
  }
  let unkGenCalled = false;
  const blockedUnknown = await runByoGeneration({
    apiKey: getInMemoryOpenRouterKey(),
    keyInfo: getInMemoryKeyInfo(),
    model: pricedModel,
    authoringPrompt: 'Generate MCQs',
    sourceText: 'Course notes on POSIX threads, mutexes, and condition variables.',
    totalQuestions: 4,
    budgetCapUsd: 1.0,
    locksImpl: null,
    fetchImpl: (async () => {
      unkGenCalled = true;
      return new Response('{}', { status: 200 });
    }) as typeof fetch,
  });
  assert.equal(blockedUnknown.ok, false);
  assert.equal(blockedUnknown.errorCode, 'KEY_LIMIT_UNKNOWN');
  assert.equal(unkGenCalled, false);

  // Missing verifier in sessionStorage -> clean error without exchange call
  let missingVerifierFetchHit = false;
  const missingVerifierRes = await completeOpenRouterPkceCallback({
    search: '?code=c1&or_state=st_missing',
    href: 'https://jayed.is-a.dev/elo-drill/?code=c1&or_state=st_missing',
    storage: createMemoryStorage(),
    nowMs: now,
    fetchImpl: (async () => {
      missingVerifierFetchHit = true;
      return new Response('{}', { status: 200 });
    }) as typeof fetch,
  });
  assert.equal(missingVerifierRes.status, 'error');
  assert.equal(missingVerifierFetchHit, false);

  // Failed token exchange (HTTP 400) -> clean error, no key stored
  clearInMemoryOpenRouterKey();
  storage.setItem(
    PKCE_SESSION_KEY,
    JSON.stringify({ verifier: 'v123', state: 'st_fail400', createdAtMs: now })
  );
  const failedExchangeRes = await completeOpenRouterPkceCallback({
    search: '?code=bad&or_state=st_fail400',
    href: 'https://jayed.is-a.dev/elo-drill/?code=bad&or_state=st_fail400',
    storage,
    nowMs: now,
    fetchImpl: (async () => new Response('invalid_grant', { status: 400 })) as typeof fetch,
  });
  assert.equal(failedExchangeRes.status, 'error');
  assert.match(failedExchangeRes.message, /HTTP 400/);
  assert.equal(getInMemoryOpenRouterKey(), null);

  // 7. withByoWebLock returns reason:'busy' when locked
  const busyLock = await withByoWebLock(async () => 42, {
    async request(_name, _opts, cb) {
      return cb(null);
    },
  });
  assert.deepEqual(busyLock, { acquired: false, reason: 'busy' });

  clearInMemoryOpenRouterKey();
  resetSessionSpendLedgers();
});
