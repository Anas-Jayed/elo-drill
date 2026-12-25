import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSameOriginPoolShareUrl,
  isValidCommunityPoolId,
  resolveSameOriginPoolUrl,
} from '../src/utils/communityUrl';

test('resolveSameOriginPoolUrl accepts clean relative community paths', () => {
  assert.equal(
    resolveSameOriginPoolUrl('community/algo-structures-l2-fr.json', './'),
    './community/algo-structures-l2-fr.json'
  );
  assert.equal(
    resolveSameOriginPoolUrl('community/systemes-c-linux-fr.json', '/elo-drill/'),
    '/elo-drill/community/systemes-c-linux-fr.json'
  );
  assert.equal(
    resolveSameOriginPoolUrl('/community/bdd-sql-l2-fr.json', '/elo-drill'),
    '/elo-drill/community/bdd-sql-l2-fr.json'
  );
});

test('resolveSameOriginPoolUrl rejects external URLs, protocol-relative URLs, and schemes', () => {
  assert.equal(resolveSameOriginPoolUrl('https://evil.example/pool.json', './'), null);
  assert.equal(resolveSameOriginPoolUrl('http://evil.example/pool.json', './'), null);
  assert.equal(resolveSameOriginPoolUrl('//evil.example/pool.json', './'), null);
  assert.equal(resolveSameOriginPoolUrl('javascript:alert(1)', './'), null);
  assert.equal(resolveSameOriginPoolUrl('data:application/json,[]', './'), null);
});

test('resolveSameOriginPoolUrl rejects path traversal, backslashes, query smuggling, and blanks', () => {
  assert.equal(resolveSameOriginPoolUrl('../secret.json', './'), null);
  assert.equal(resolveSameOriginPoolUrl('community/../secret.json', './'), null);
  assert.equal(resolveSameOriginPoolUrl('community/./pool.json', './'), null);
  assert.equal(resolveSameOriginPoolUrl('community\\pool.json', './'), null);
  assert.equal(resolveSameOriginPoolUrl('community/pool.json?x=1', './'), null);
  assert.equal(resolveSameOriginPoolUrl('community/pool.json#frag', './'), null);
  assert.equal(resolveSameOriginPoolUrl('   ', './'), null);
});

test('isValidCommunityPoolId accepts slug IDs and rejects URLs or traversal', () => {
  assert.equal(isValidCommunityPoolId('unistra-l2-algo-structures-fr'), true);
  assert.equal(isValidCommunityPoolId('pool_2026.v1'), true);
  assert.equal(isValidCommunityPoolId('https://evil.example/pool.json'), false);
  assert.equal(isValidCommunityPoolId('../etc/passwd'), false);
  assert.equal(isValidCommunityPoolId(''), false);
});

test('buildSameOriginPoolShareUrl produces a clean same-origin ?pool=<id> URL', () => {
  assert.equal(
    buildSameOriginPoolShareUrl(
      'unistra-l2-bdd-sql-fr',
      'https://jayed.is-a.dev/elo-drill/?foo=bar#hash'
    ),
    'https://jayed.is-a.dev/elo-drill/?pool=unistra-l2-bdd-sql-fr'
  );
  assert.equal(
    buildSameOriginPoolShareUrl('https://evil.example/x', 'https://jayed.is-a.dev/elo-drill/'),
    null
  );
  assert.equal(
    buildSameOriginPoolShareUrl('unistra-l2-bdd-sql-fr', 'javascript:alert(1)'),
    null
  );
});
