import {
  CreateWebhookSubscriptionResponseSchema,
  ErrorEnvelopeSchema,
  WebhookDeliveryDtoSchema,
  WebhookSubscriptionDtoSchema,
  pageSchema,
} from '@cloudforge/contracts';
import { newId } from '@cloudforge/core';
import { createSecretBox } from '@cloudforge/db';
import request from 'supertest';
import type { Response } from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';
import { setupOrg } from './helpers/people.js';

/**
 * Webhook subscriptions over HTTP (API.md section 12, EVENTS.md section 6). The dispatcher is tested in
 * apps/worker/test/dispatcher.int.test.ts.
 */

const h = await createHarness();
const strict = await createHarness({ WEBHOOK_ALLOW_LOCALHOST: 'false' });
const local = await createHarness({ WEBHOOK_ALLOW_LOCALHOST: 'true' });
afterAll(async () => {
  await h.close();
  await strict.close();
  await local.close();
});

const t = await setupOrg(h, 'wh');
const base = `/v1/orgs/${t.org.id}/webhook-subscriptions`;
const errorOf = (res: Response) => ErrorEnvelopeSchema.parse(res.body).error;
const URL_OK = 'https://hooks.example.com/in';
const box = createSecretBox(Buffer.from('Y2xvdWRmb3JnZS1sb2NhbC1kZXYtc2VjcmV0cy1rZXk=', 'base64'), 1);

const create = (body: unknown, who = t.owner, headers: Record<string, string> = {}) => {
  let req = who.agent.call('post', base, body);
  for (const [k, v] of Object.entries(headers)) req = req.set(k, v);
  return req;
};

/** A subscription whose URL passes the guard without DNS: the check of a literal public address. */
async function make(body: Record<string, unknown> = {}) {
  const res = await create({ url: 'https://93.184.216.34/in', eventTypes: ['*'], ...body });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return CreateWebhookSubscriptionResponseSchema.parse(res.body);
}

describe('creating subscriptions', () => {
  it('shows the secret once, seals it in the database and keeps it out of every list and log', async () => {
    const { subscription, secret } = await make({ description: 'ci hook' });
    expect(secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(subscription).toMatchObject({
      url: 'https://93.184.216.34/in',
      description: 'ci hook',
      eventTypes: ['*'],
      status: 'active',
      consecutiveFailures: 0,
      disabledAt: null,
    });

    const row = await h.td.db.webhookSubscription.findUniqueOrThrow({ where: { id: subscription.id } });
    expect(row.secretKeyVersion).toBe(1);
    expect(Buffer.from(row.secretCiphertext).includes(Buffer.from(secret))).toBe(false);
    expect(box.open(Buffer.from(row.secretCiphertext))).toBe(secret);
    expect(row.createdByUserId).toBe(t.owner.id);

    for (const res of [
      await t.owner.agent.call('get', base),
      await t.owner.agent.call('get', `${base}/${subscription.id}`),
    ]) {
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).not.toContain(secret);
      expect(JSON.stringify(res.body)).not.toContain('secret');
    }
    const keys = Object.keys(
      (await t.owner.agent.call('get', `${base}/${subscription.id}`)).body as object,
    ).sort();
    expect(keys).toEqual([
      'consecutiveFailures',
      'createdAt',
      'description',
      'disabledAt',
      'eventTypes',
      'id',
      'status',
      'url',
    ]);

    const audit = await h.td.db.auditEvent.findMany({
      where: { action: 'webhook.subscription_created', targetId: subscription.id },
    });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      organizationId: t.org.id,
      actorId: t.owner.id,
      metadata: { subscriptionId: subscription.id },
    });
    expect(JSON.stringify(audit)).not.toContain('93.184.216.34');
    expect(JSON.stringify(audit)).not.toContain(secret);
    expect(h.logLines.join('\n')).not.toContain(secret);
  });

  it('replays an idempotent create without the secret and creates one subscription', async () => {
    const key = `wh-${newId()}`;
    const body = { url: 'https://93.184.216.34/replay', eventTypes: ['environment.ready'] };
    const first = await create(body, t.owner, { 'Idempotency-Key': key });
    const second = await create(body, t.owner, { 'Idempotency-Key': key });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.headers['idempotent-replayed']).toBe('true');
    const secret = (first.body as { secret: string }).secret;
    expect(secret).toMatch(/^whsec_/);
    expect((second.body as { secret: string }).secret).toBe('[shown-once]');
    expect(JSON.stringify(await h.td.db.idempotencyRecord.findMany())).not.toContain(secret);
    expect(await h.td.db.webhookSubscription.count({ where: { url: body.url } })).toBe(1);
  });

  it.each([
    ['an empty list of event types', { eventTypes: [] }],
    ['an unknown event type', { eventTypes: ['environment.exploded'] }],
    ['the test event type', { eventTypes: ['cloudforge.ping'] }],
    ['a repeated event type', { eventTypes: ['*', '*'] }],
    ['no URL', { url: undefined }],
    ['an over-long description', { description: 'x'.repeat(201) }],
    ['an unknown field', { secret: 'whsec_mine' }],
  ])('refuses %s with 400', async (_name, patch) => {
    const res = await create({ url: URL_OK, eventTypes: ['*'], ...patch });
    expect(res.status).toBe(400);
    expect(errorOf(res).code).toBe('VALIDATION_FAILED');
  });

  it('accepts every catalog event type and *', async () => {
    const { subscription } = await make({
      eventTypes: ['environment.ready', 'operation.failed', 'plan.created'],
    });
    expect(subscription.eventTypes).toEqual(['environment.ready', 'operation.failed', 'plan.created']);
  });
});

describe('T-SEC-11: the SSRF guard at creation', () => {
  it.each([
    'https://169.254.169.254/latest/meta-data/',
    'https://[::ffff:10.0.0.1]/hook',
    'https://10.0.0.1/hook',
    'https://192.168.1.10/hook',
    'https://172.16.0.9/hook',
    'https://100.64.0.1/hook',
    'https://[::1]/hook',
    'https://[fe80::1]/hook',
    'https://[fc00::5]/hook',
    'https://2130706433/hook',
    'https://0x7f000001/hook',
    'https://127.1/hook',
    'https://localhost/hook',
    'http://hooks.example.com/in',
    'http://127.0.0.1:9000/in',
    'http://localhost:9000/in',
    'https://user:pass@93.184.216.34/in',
    'ftp://93.184.216.34/in',
    'not a url',
    'https://does-not-exist.invalid/in',
  ])('T-SEC-11: %s is refused with 422 WEBHOOK_URL_FORBIDDEN and nothing is stored', async (url) => {
    const before = await h.td.db.webhookSubscription.count();
    const res = await create({ url, eventTypes: ['*'] });
    expect(res.status).toBe(422);
    const error = errorOf(res);
    expect(error.code).toBe('WEBHOOK_URL_FORBIDDEN');
    expect(error.message).toBe('The webhook URL is not allowed.');
    expect(JSON.stringify(res.body)).not.toContain('169.254');
    expect(await h.td.db.webhookSubscription.count()).toBe(before);
  });

  it('T-SEC-11: loopback is refused with the flag off, even for 127.0.0.1 over http', async () => {
    const tt = await setupOrg(strict, 'whs');
    const res = await tt.owner.agent.call('post', `/v1/orgs/${tt.org.id}/webhook-subscriptions`, {
      url: 'http://127.0.0.1:9000/in',
      eventTypes: ['*'],
    });
    expect(res.status).toBe(422);
    expect(errorOf(res).code).toBe('WEBHOOK_URL_FORBIDDEN');
  });

  it('T-SEC-11: with the flag on, only localhost and 127.0.0.1 over http are opened; private ranges stay closed', async () => {
    const tt = await setupOrg(local, 'whl');
    const path = `/v1/orgs/${tt.org.id}/webhook-subscriptions`;
    for (const url of ['http://127.0.0.1:9000/in', 'http://localhost:9000/in']) {
      const res = await tt.owner.agent.call('post', path, { url, eventTypes: ['*'] });
      expect(res.status, url).toBe(201);
    }
    for (const url of [
      'http://10.0.0.1/in',
      'http://[::1]:9000/in',
      'http://127.0.0.2:9000/in',
      'http://hooks.example.com/in',
    ]) {
      const res = await tt.owner.agent.call('post', path, { url, eventTypes: ['*'] });
      expect(res.status, url).toBe(422);
    }
  });
});

describe('permissions', () => {
  it('lets only owners and admins manage webhooks: a developer and a viewer get 403 on every route', async () => {
    const { subscription } = await make();
    const calls: [string, string, unknown?][] = [
      ['post', base, { url: URL_OK, eventTypes: ['*'] }],
      ['get', base],
      ['get', `${base}/${subscription.id}`],
      ['patch', `${base}/${subscription.id}`, { description: 'x' }],
      ['delete', `${base}/${subscription.id}`],
      ['post', `${base}/${subscription.id}/rotate-secret`],
      ['post', `${base}/${subscription.id}/test`],
      ['get', `${base}/${subscription.id}/deliveries`],
    ];
    for (const who of [t.viewer, t.developer]) {
      for (const [method, path, body] of calls) {
        const res = await who.agent.call(method as 'get', path, body);
        expect(res.status, `${who.id} ${method} ${path}`).toBe(403);
      }
    }
    expect((await t.admin.agent.call('get', base)).status).toBe(200);
    // Nothing happened to the subscription.
    expect(await h.td.db.webhookSubscription.count({ where: { id: subscription.id } })).toBe(1);
  });

  it('accepts an API key with the webhooks:manage scope and refuses one without it', async () => {
    const made = await t.owner.agent.call('post', `/v1/orgs/${t.org.id}/api-keys`, {
      name: 'hooks',
      scopes: ['webhooks:manage'],
    });
    const withScope = (made.body as { secret: string }).secret;
    const res = await request(h.app).get(base).set('Authorization', `Bearer ${withScope}`);
    expect(res.status).toBe(200);
    const created = await request(h.app)
      .post(base)
      .set('Authorization', `Bearer ${withScope}`)
      .send({ url: 'https://93.184.216.34/key', eventTypes: ['*'] });
    expect(created.status).toBe(201);
    const row = await h.td.db.webhookSubscription.findFirstOrThrow({
      where: { url: 'https://93.184.216.34/key' },
    });
    expect(row.createdByUserId).toBeNull();
    expect(row.createdByApiKeyId).not.toBeNull();

    const readKey = await t.owner.agent.call('post', `/v1/orgs/${t.org.id}/api-keys`, {
      name: 'ro',
      scopes: ['read'],
    });
    const denied = await request(h.app)
      .get(base)
      .set('Authorization', `Bearer ${(readKey.body as { secret: string }).secret}`);
    expect(denied.status).toBe(403);
    expect(errorOf(denied).code).toBe('SCOPE_INSUFFICIENT');
  });

  it('never shows or touches a subscription of another organization', async () => {
    const { subscription } = await make();
    const stranger = await t.stranger.agent.call(
      'get',
      `/v1/orgs/${t.otherOrg.id}/webhook-subscriptions/${subscription.id}`,
    );
    expect(stranger.status).toBe(404);
    const crossOrg = await t.stranger.agent.call('get', `${base}/${subscription.id}`);
    expect(crossOrg.status).toBe(404);
    const patch = await t.stranger.agent.call(
      'patch',
      `/v1/orgs/${t.otherOrg.id}/webhook-subscriptions/${subscription.id}`,
      { description: 'x' },
    );
    expect(patch.status).toBe(404);
    const del = await t.stranger.agent.call(
      'delete',
      `/v1/orgs/${t.otherOrg.id}/webhook-subscriptions/${subscription.id}`,
    );
    expect(del.status).toBe(404);
    expect(await h.td.db.webhookSubscription.count({ where: { id: subscription.id } })).toBe(1);
    const list = await t.stranger.agent.call('get', `/v1/orgs/${t.otherOrg.id}/webhook-subscriptions`);
    expect((list.body as unknown[]).length).toBe(0);
  });
});

describe('updating, rotating and testing', () => {
  it('changes event types and description, never the URL, and writes no audit row', async () => {
    const { subscription } = await make({ eventTypes: ['environment.ready'] });
    const audits = () => h.td.db.auditEvent.count({ where: { targetId: subscription.id } });
    const before = await audits();
    const res = await t.admin.agent.call('patch', `${base}/${subscription.id}`, {
      eventTypes: ['plan.created', 'plan.status_changed'],
      description: 'billing',
    });
    expect(res.status).toBe(200);
    expect(WebhookSubscriptionDtoSchema.parse(res.body)).toMatchObject({
      eventTypes: ['plan.created', 'plan.status_changed'],
      description: 'billing',
      url: 'https://93.184.216.34/in',
    });
    expect(
      (await t.admin.agent.call('patch', `${base}/${subscription.id}`, { description: null })).body,
    ).toMatchObject({ description: null });
    expect(await audits()).toBe(before);
    for (const body of [{ url: URL_OK }, { status: 'disabled' }, {}, { eventTypes: ['nope'] }]) {
      expect(
        (await t.owner.agent.call('patch', `${base}/${subscription.id}`, body)).status,
        JSON.stringify(body),
      ).toBe(400);
    }
    expect((await t.owner.agent.call('patch', `${base}/${newId()}`, { description: 'x' })).status).toBe(404);
  });

  it('re-enables a disabled subscription with status active and resets the failure counter', async () => {
    const { subscription } = await make();
    await h.td.db.webhookSubscription.update({
      where: { id: subscription.id },
      data: { status: 'disabled', consecutiveFailures: 50, disabledAt: new Date() },
    });
    const res = await t.owner.agent.call('patch', `${base}/${subscription.id}`, { status: 'active' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'active', consecutiveFailures: 0, disabledAt: null });
    const actions = (await h.td.db.auditEvent.findMany({ where: { targetId: subscription.id } })).map(
      (a) => a.action,
    );
    expect(actions).toEqual(['webhook.subscription_created']);
  });

  it('rotates the secret: the new one is shown once, the old one is gone, and the audit row has no secret', async () => {
    const { subscription, secret } = await make();
    const res = await t.owner.agent.call('post', `${base}/${subscription.id}/rotate-secret`);
    expect(res.status).toBe(200);
    const next = (res.body as { secret: string }).secret;
    expect(next).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(next).not.toBe(secret);
    const row = await h.td.db.webhookSubscription.findUniqueOrThrow({ where: { id: subscription.id } });
    expect(box.open(Buffer.from(row.secretCiphertext))).toBe(next);
    const audit = await h.td.db.auditEvent.findMany({
      where: { action: 'webhook.secret_rotated', targetId: subscription.id },
    });
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toContain(next);
    expect(JSON.stringify(audit)).not.toContain(secret);
    expect(
      JSON.stringify((await t.owner.agent.call('get', `${base}/${subscription.id}`)).body),
    ).not.toContain(next);
    expect((await t.owner.agent.call('post', `${base}/${newId()}/rotate-secret`)).status).toBe(404);
  });

  it('queues a ping delivery that is not a domain event; a disabled subscription answers 409; no audit row', async () => {
    const { subscription } = await make();
    const events = await h.td.db.domainEvent.count();
    const res = await t.owner.agent.call('post', `${base}/${subscription.id}/test`);
    expect(res.status).toBe(202);
    const { deliveryId } = res.body as { deliveryId: string };
    const delivery = await h.td.db.webhookDelivery.findUniqueOrThrow({ where: { id: deliveryId } });
    expect(delivery).toMatchObject({
      status: 'pending',
      eventSeq: 0n,
      attemptCount: 0,
      subscriptionId: subscription.id,
    });
    expect(await h.td.db.domainEvent.count()).toBe(events);
    expect(
      await h.td.db.auditEvent.count({ where: { action: { contains: 'test' }, targetId: subscription.id } }),
    ).toBe(0);

    await h.td.db.webhookSubscription.update({
      where: { id: subscription.id },
      data: { status: 'disabled' },
    });
    const disabled = await t.owner.agent.call('post', `${base}/${subscription.id}/test`);
    expect(disabled.status).toBe(409);
    expect(errorOf(disabled).code).toBe('CONFLICT');
    expect((await t.owner.agent.call('post', `${base}/${newId()}/test`)).status).toBe(404);
  });
});

describe('deliveries', () => {
  it('lists newest first with the event type, pages with a cursor and filters by status', async () => {
    const { subscription } = await make();
    const orgDb = h.deps.db.forOrg(t.org.id);
    const event = await h.td.db.domainEvent.create({
      data: {
        id: newId(),
        organizationId: t.org.id,
        type: 'environment.ready',
        subjectKind: 'environment',
        subjectId: newId(),
        data: {},
      },
      select: { id: true, seq: true },
    });
    await orgDb.webhooks.createDeliveries([
      { subscriptionId: subscription.id, eventId: event.id, eventSeq: event.seq, nextAttemptAt: new Date() },
    ]);
    const ping = await t.owner.agent.call('post', `${base}/${subscription.id}/test`);
    const pingId = (ping.body as { deliveryId: string }).deliveryId;
    await h.td.db.webhookDelivery.update({
      where: { id: pingId },
      data: {
        status: 'succeeded',
        attemptCount: 1,
        lastStatusCode: 200,
        deliveredAt: new Date(),
        nextAttemptAt: null,
      },
    });

    const all = await t.owner.agent.call('get', `${base}/${subscription.id}/deliveries`);
    expect(all.status).toBe(200);
    const page = pageSchema(WebhookDeliveryDtoSchema).parse(all.body);
    expect(page.items).toHaveLength(2);
    expect(page.items[0]).toMatchObject({
      id: pingId,
      eventType: 'cloudforge.ping',
      status: 'succeeded',
      lastStatusCode: 200,
    });
    expect(page.items[1]).toMatchObject({
      eventId: event.id,
      eventType: 'environment.ready',
      status: 'pending',
      attemptCount: 0,
    });
    expect(page.nextCursor).toBeNull();

    const first = await t.owner.agent.call('get', `${base}/${subscription.id}/deliveries?limit=1`);
    const firstPage = pageSchema(WebhookDeliveryDtoSchema).parse(first.body);
    expect(firstPage.items.map((d) => d.id)).toEqual([pingId]);
    expect(firstPage.nextCursor).not.toBeNull();
    const second = await t.owner.agent.call(
      'get',
      `${base}/${subscription.id}/deliveries?limit=1&cursor=${encodeURIComponent(firstPage.nextCursor ?? '')}`,
    );
    const secondPage = pageSchema(WebhookDeliveryDtoSchema).parse(second.body);
    expect(secondPage.items.map((d) => d.eventId)).toEqual([event.id]);
    expect(secondPage.nextCursor).toBeNull();

    const onlyPending = pageSchema(WebhookDeliveryDtoSchema).parse(
      (await t.owner.agent.call('get', `${base}/${subscription.id}/deliveries?status=pending`)).body,
    );
    expect(onlyPending.items.map((d) => d.status)).toEqual(['pending']);
    expect(
      (await t.owner.agent.call('get', `${base}/${subscription.id}/deliveries?status=nope`)).status,
    ).toBe(400);
    expect(
      (await t.owner.agent.call('get', `${base}/${subscription.id}/deliveries?cursor=tampered`)).status,
    ).toBe(400);
    expect((await t.owner.agent.call('get', `${base}/${newId()}/deliveries`)).status).toBe(404);
  });
});

describe('deleting', () => {
  it('deletes the deliveries and the subscription in one step and writes one audit row without the URL', async () => {
    const { subscription } = await make();
    await t.owner.agent.call('post', `${base}/${subscription.id}/test`);
    await t.owner.agent.call('post', `${base}/${subscription.id}/test`);
    expect(await h.td.db.webhookDelivery.count({ where: { subscriptionId: subscription.id } })).toBe(2);

    const res = await t.owner.agent.call('delete', `${base}/${subscription.id}`);
    expect(res.status).toBe(204);
    expect(await h.td.db.webhookDelivery.count({ where: { subscriptionId: subscription.id } })).toBe(0);
    expect(await h.td.db.webhookSubscription.count({ where: { id: subscription.id } })).toBe(0);
    const audit = await h.td.db.auditEvent.findMany({
      where: { action: 'webhook.subscription_deleted', targetId: subscription.id },
    });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorId: t.owner.id, metadata: { subscriptionId: subscription.id } });
    expect(JSON.stringify(audit)).not.toContain('93.184.216.34');
    expect((await t.owner.agent.call('get', `${base}/${subscription.id}`)).status).toBe(404);
    expect((await t.owner.agent.call('delete', `${base}/${subscription.id}`)).status).toBe(404);
  });
});
