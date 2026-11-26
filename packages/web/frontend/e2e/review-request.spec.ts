import assert from 'node:assert/strict';
import { test } from '@playwright/test';

test('bounds Review requests and preserves uncertain mutation outcomes without automatic retries', async () => {
const { reviewRequest } = await import(new URL('../src/review-request.ts', import.meta.url).href);
const originalFetch = globalThis.fetch;
let checks = 0;
const pending = () => new Promise<Response>(() => {});
try {
  let calls = 0;
  let sentHeaders: HeadersInit | undefined;
  globalThis.fetch = (async (_url: string, init?: RequestInit) => { calls++; sentHeaders = init?.headers; return new Response(JSON.stringify({ saved: true }), { status: 200 }); }) as typeof fetch;
  assert.deepEqual(await reviewRequest('/synthetic', { method: 'POST', body: '{}' }), { saved: true });
  assert.equal(calls, 1);
  // The server rejects a mutation without the request marker (L1).
  assert.equal(new Headers(sentHeaders).get('x-saldo-request'), '1'); checks++;
  globalThis.fetch = (async () => new Response(JSON.stringify({ error: 'Synthetic conflict' }), { status: 409 })) as typeof fetch;
  await assert.rejects(reviewRequest('/synthetic', { method: 'POST' }), /Synthetic conflict/); checks++;
  globalThis.fetch = (() => pending()) as typeof fetch;
  await assert.rejects(reviewRequest('/synthetic', { method: 'POST' }, 20), /timed out.*may have been saved/i); checks++;
  await assert.rejects(reviewRequest('/synthetic', undefined, 20), /Loading.*timed out/); checks++;
  globalThis.fetch = (async () => ({ ok: true, json: () => new Promise(() => {}) })) as unknown as typeof fetch;
  await assert.rejects(reviewRequest('/synthetic', { method: 'POST' }, 20), /timed out.*may have been saved/i); checks++;
  calls = 0;
  globalThis.fetch = (async () => { calls++; throw new TypeError('Synthetic network failure'); }) as typeof fetch;
  await assert.rejects(reviewRequest('/synthetic', { method: 'POST' }), /interrupted.*may have been saved/i);
  assert.equal(calls, 1); checks++;
  calls = 0;
  const cancelled = new AbortController(); cancelled.abort(new Error('Synthetic cancellation'));
  await assert.rejects(reviewRequest('/synthetic', { signal: cancelled.signal }), /Synthetic cancellation/);
  assert.equal(calls, 0); checks++;
  const caller = new AbortController();
  globalThis.fetch = (() => pending()) as typeof fetch;
  const request = reviewRequest('/synthetic', { method: 'POST', signal: caller.signal });
  caller.abort();
  await assert.rejects(request, /interrupted.*may have been saved/i); checks++;
  let unhandled = 0;
  const onUnhandled = () => { unhandled++; };
  process.on('unhandledRejection', onUnhandled);
  globalThis.fetch = (() => new Promise((_resolve, reject) => setTimeout(() => reject(new TypeError('Late synthetic failure')), 35))) as typeof fetch;
  await assert.rejects(reviewRequest('/synthetic', { method: 'POST' }, 10), /timed out/);
  await new Promise(resolve => setTimeout(resolve, 55));
  process.removeListener('unhandledRejection', onUnhandled);
  assert.equal(unhandled, 0); checks++;
  assert.equal(checks, 9);
} finally { globalThis.fetch = originalFetch; }
});
