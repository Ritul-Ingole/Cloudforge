import { describe, expect, it } from 'vitest';
import { createApiClient } from '../src/index.js';

type Call = { url: string; init: RequestInit };

const ORG = '0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e10';
const SUB = '0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e11';
const subscription = {
  id: SUB,
  url: 'https://hooks.example.com/in',
  description: null,
  eventTypes: ['*'],
  status: 'active',
  consecutiveFailures: 0,
  createdAt: '2027-01-05T10:22:31.123Z',
  disabledAt: null,
};

function client(respond: (call: Call) => Response) {
  const calls: Call[] = [];
  const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: input instanceof Request ? input.url : input.toString(), init: init ?? {} };
    calls.push(call);
    return Promise.resolve(respond(call));
  }) as typeof fetch;
  return {
    calls,
    api: createApiClient({ baseUrl: 'http://api.test', getCsrfToken: () => 'tok', fetchImpl }),
  };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('webhook subscriptions', () => {
  it('creates with an Idempotency-Key and parses the one-time secret', async () => {
    const { api, calls } = client(() => json({ subscription, secret: 'whsec_abc' }, 201));
    const out = await api.createWebhookSubscription(ORG, { url: subscription.url, eventTypes: ['*'] });
    expect(out.secret).toBe('whsec_abc');
    expect(calls[0]?.url).toBe(`http://api.test/v1/orgs/${ORG}/webhook-subscriptions`);
    expect(calls[0]?.init.method).toBe('POST');
    expect(new Headers(calls[0]?.init.headers).get('idempotency-key')).toBeTruthy();
  });

  it('lists, gets, updates, rotates, tests and deletes on the documented paths', async () => {
    const { api, calls } = client((call) => {
      if (call.url.endsWith('/rotate-secret')) return json({ secret: 'whsec_new' });
      if (call.url.endsWith('/test')) return json({ deliveryId: SUB }, 202);
      if (call.init.method === 'DELETE') return new Response(null, { status: 204 });
      if (call.url.endsWith('/webhook-subscriptions')) return json([subscription]);
      return json(subscription);
    });
    expect(await api.listWebhookSubscriptions(ORG)).toHaveLength(1);
    expect((await api.getWebhookSubscription(ORG, SUB)).id).toBe(SUB);
    await api.updateWebhookSubscription(ORG, SUB, { status: 'active' });
    expect((await api.rotateWebhookSecret(ORG, SUB)).secret).toBe('whsec_new');
    expect((await api.testWebhookSubscription(ORG, SUB)).deliveryId).toBe(SUB);
    await api.deleteWebhookSubscription(ORG, SUB);
    expect(
      calls.map((c) => `${c.init.method ?? 'GET'} ${c.url.replace(`http://api.test/v1/orgs/${ORG}`, '')}`),
    ).toEqual([
      'GET /webhook-subscriptions',
      `GET /webhook-subscriptions/${SUB}`,
      `PATCH /webhook-subscriptions/${SUB}`,
      `POST /webhook-subscriptions/${SUB}/rotate-secret`,
      `POST /webhook-subscriptions/${SUB}/test`,
      `DELETE /webhook-subscriptions/${SUB}`,
    ]);
    expect(JSON.parse(calls[2]?.init.body as string)).toEqual({ status: 'active' });
  });

  it('pages deliveries with a status filter and a cursor', async () => {
    const { api, calls } = client(() => json({ items: [], nextCursor: null }));
    await api.listWebhookDeliveries(ORG, SUB, { status: 'abandoned', cursor: 'c1', limit: 5 });
    const url = new URL(calls[0]?.url ?? '');
    expect(url.pathname).toBe(`/v1/orgs/${ORG}/webhook-subscriptions/${SUB}/deliveries`);
    expect(Object.fromEntries(url.searchParams)).toEqual({ status: 'abandoned', cursor: 'c1', limit: '5' });
  });
});
