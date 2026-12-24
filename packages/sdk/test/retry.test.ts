import { describe, expect, it } from 'vitest';
import { CloudForgeApiError } from '../src/errors.js';
import { MAX_DELAY_MS, createRetryingFetch, retryDelayMs } from '../src/retry.js';

const reply = (status: number, headers: Record<string, string> = {}): Response =>
  new Response('{}', { status, headers });

function setup(script: (Response | Error)[]) {
  const seen: Request[] = [];
  const sleeps: number[] = [];
  let i = 0;
  const fakeFetch = ((input: Request) => {
    seen.push(input);
    const next = script[Math.min(i, script.length - 1)];
    i += 1;
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next?.clone() ?? reply(500));
  }) as unknown as typeof fetch;
  const run = createRetryingFetch({
    fetch: fakeFetch,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    random: () => 0.5,
  });
  return { run, seen, sleeps };
}

describe('retry delay', () => {
  it('uses Retry-After seconds when present', () => {
    expect(retryDelayMs(0, reply(429, { 'Retry-After': '2' }), () => 0.9)).toBe(2000);
  });

  it('falls back to backoff for an HTTP-date Retry-After', () => {
    const date = 'Wed, 21 Oct 2026 07:28:00 GMT';
    expect(retryDelayMs(1, reply(429, { 'Retry-After': date }), () => 0.5)).toBe(0.5 * 500 * 2);
  });

  it('uses 500 ms * 2^n with full jitter without Retry-After', () => {
    expect(retryDelayMs(0, undefined, () => 1)).toBe(500);
    expect(retryDelayMs(2, undefined, () => 1)).toBe(2000);
    expect(retryDelayMs(2, undefined, () => 0)).toBe(0);
  });

  it('caps both kinds of delay at 10 s', () => {
    expect(retryDelayMs(0, reply(503, { 'Retry-After': '99' }), () => 0)).toBe(MAX_DELAY_MS);
    expect(retryDelayMs(10, undefined, () => 1)).toBe(MAX_DELAY_MS);
  });
});

describe('retrying fetch', () => {
  it('retries 429 after the Retry-After delay and returns the next answer', async () => {
    const { run, seen, sleeps } = setup([reply(429, { 'Retry-After': '3' }), reply(200)]);
    const res = await run('http://x.test/a');
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(2);
    expect(sleeps).toEqual([3000]);
  });

  it('retries 503 and network errors', async () => {
    const { run, seen } = setup([reply(503), new TypeError('fetch failed'), reply(201)]);
    const res = await run('http://x.test/a');
    expect(res.status).toBe(201);
    expect(seen).toHaveLength(3);
  });

  it('does not retry 422, 400, 404 or 500', async () => {
    for (const status of [400, 404, 422, 500]) {
      const { run, seen } = setup([reply(status), reply(200)]);
      const res = await run('http://x.test/a');
      expect(res.status).toBe(status);
      expect(seen).toHaveLength(1);
    }
  });

  it('stops after 3 retries and returns the last 429', async () => {
    const { run, seen, sleeps } = setup([reply(429)]);
    const res = await run('http://x.test/a');
    expect(res.status).toBe(429);
    expect(seen).toHaveLength(4);
    expect(sleeps).toHaveLength(3);
  });

  it('throws NETWORK_ERROR with status 0 after the last retry', async () => {
    const { run, seen } = setup([new TypeError('connection reset')]);
    const err = await run('http://x.test/a').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CloudForgeApiError);
    expect(err).toMatchObject({ status: 0, code: 'NETWORK_ERROR', requestId: '' });
    expect(seen).toHaveLength(4);
  });

  it('sends the same headers and body on every attempt', async () => {
    const { run, seen } = setup([reply(503), reply(503), reply(200)]);
    await run('http://x.test/a', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'same-key', 'Content-Type': 'application/json' },
      body: JSON.stringify({ a: 1 }),
    });
    expect(seen).toHaveLength(3);
    for (const r of seen) {
      expect(r.headers.get('idempotency-key')).toBe('same-key');
      expect(await r.text()).toBe('{"a":1}');
    }
  });
});
