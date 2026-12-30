import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fetchFromApi } from '../dist/rate-limits.js';

// All tests stub global fetch; nothing here touches the network or the
// /tmp/claude cache. Timers are mocked so timeouts run instantly.

const realFetch = globalThis.fetch;
let calls;

beforeEach(() => {
  calls = [];
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

function stubFetch(handler) {
  globalThis.fetch = (url, init = {}) => {
    calls.push({ url, init });
    return handler(calls.length, init);
  };
}

function jsonResponse(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    json: async () => body,
  };
}

// A promise that settles only when the request's signal aborts.
function hangUntilAborted(signal) {
  return new Promise((_resolve, reject) => {
    if (!signal) return; // no signal: would hang forever
    signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')));
  });
}

// Let pending promise callbacks run (setImmediate is not mocked).
const flush = () => new Promise((resolve) => setImmediate(resolve));

const USAGE = { five_hour: { utilization: 12 }, seven_day: { utilization: 34 } };

test('clears the abort timer when fetch rejects at once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  stubFetch(() => Promise.reject(new TypeError('fetch failed')));

  await assert.rejects(fetchFromApi('token'), /fetch failed/);

  const { signal } = calls[0].init;
  assert.ok(signal, 'request has an abort signal');
  t.mock.timers.tick(10_000);
  assert.equal(signal.aborted, false, 'timer was cleared, so it never fired');
});

test('clears the abort timer after a successful response', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  stubFetch(async () => jsonResponse(200, USAGE));

  assert.deepEqual(await fetchFromApi('token'), USAGE);

  t.mock.timers.tick(10_000);
  assert.equal(calls[0].init.signal.aborted, false);
});

test('keeps the timeout active until the response body has been read', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  stubFetch(async (_n, init) => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    json: () => hangUntilAborted(init.signal),
  }));

  const result = fetchFromApi('token');
  await flush();
  t.mock.timers.tick(4999);
  await flush();
  assert.equal(calls[0].init.signal.aborted, false);
  t.mock.timers.tick(1);

  await assert.rejects(result);
  assert.equal(calls[0].init.signal.aborted, true, 'stalled body read was aborted');
});

test('429 retry has its own abort timeout, so a stalled retry cannot hang', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  stubFetch((n, init) =>
    n === 1
      ? Promise.resolve(jsonResponse(429, null, { 'retry-after': '0' }))
      : hangUntilAborted(init.signal),
  );

  const result = fetchFromApi('token');
  await flush();
  t.mock.timers.tick(0); // retry-after: 0
  await flush();
  assert.equal(calls.length, 2, 'retried after 429');

  const retrySignal = calls[1].init.signal;
  assert.ok(retrySignal, 'retry request has an abort signal');
  assert.notEqual(retrySignal, calls[0].init.signal, 'retry has its own controller');

  t.mock.timers.tick(5000);
  await assert.rejects(result);
  assert.equal(retrySignal.aborted, true);
});

test('429 retry returns the retried data and clears its timer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  stubFetch(async (n) =>
    n === 1 ? jsonResponse(429, null, { 'retry-after': '1' }) : jsonResponse(200, USAGE),
  );

  const result = fetchFromApi('token');
  await flush();
  t.mock.timers.tick(999);
  await flush();
  assert.equal(calls.length, 1, 'still waiting for retry-after: 1');
  t.mock.timers.tick(1);

  assert.deepEqual(await result, USAGE);
  t.mock.timers.tick(10_000);
  assert.equal(calls[1].init.signal.aborted, false);
});

test('retry-after that is an HTTP date falls back to the default delay', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  stubFetch(async (n) =>
    n === 1
      ? jsonResponse(429, null, { 'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT' })
      : jsonResponse(200, USAGE),
  );

  const result = fetchFromApi('token');
  await flush();
  t.mock.timers.tick(499);
  await flush();
  assert.equal(calls.length, 1, 'no retry before the 500 ms default');
  t.mock.timers.tick(1);
  await flush();
  assert.equal(calls.length, 2, 'retried at the 500 ms default');

  assert.deepEqual(await result, USAGE);
});

test('large numeric retry-after is capped at 5 seconds', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  stubFetch(async (n) =>
    n === 1 ? jsonResponse(429, null, { 'retry-after': '120' }) : jsonResponse(200, USAGE),
  );

  const result = fetchFromApi('token');
  await flush();
  t.mock.timers.tick(5000);
  assert.deepEqual(await result, USAGE);
  assert.equal(calls.length, 2);
});

test('non-OK responses return null without retrying', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  stubFetch(async () => jsonResponse(500, null));

  assert.equal(await fetchFromApi('token'), null);
  assert.equal(calls.length, 1);
});

test('a process whose fetch fails at once exits without waiting for the timeout', () => {
  const moduleUrl = new URL('../dist/rate-limits.js', import.meta.url).href;
  const script = `
    globalThis.fetch = async () => { throw new TypeError('fetch failed'); };
    const { fetchFromApi } = await import(${JSON.stringify(moduleUrl)});
    await fetchFromApi('token').catch(() => {});
  `;
  const started = Date.now();
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    encoding: 'utf8',
    timeout: 10_000,
  });
  const elapsed = Date.now() - started;

  assert.equal(child.status, 0, child.stderr);
  assert.ok(elapsed < 2500, `process took ${elapsed} ms; the 5 s abort timer kept it alive`);
});
