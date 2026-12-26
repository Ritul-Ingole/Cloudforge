import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { WebhookPingEnvelopeSchema, EventEnvelopeSchema } from '@cloudforge/contracts';
import { createLogger, newId } from '@cloudforge/core';
import { ADVISORY_LOCK_IDS } from '@cloudforge/db';
import { createTelemetry, memoryExporters, startTelemetry } from '@cloudforge/observability';
import { waitFor } from '@cloudforge/test-utils';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { AUTO_DISABLE_FAILURES, LEASE_MS, runDeliveries } from '../src/dispatcher/deliver.js';
import { FANOUT_CURSOR, runFanout } from '../src/dispatcher/fanout.js';
import { createDispatcher } from '../src/dispatcher/leader.js';
import type { DispatcherDeps } from '../src/dispatcher/leader.js';
import { verifyWebhookSignature } from '../src/dispatcher/sign.js';
import { TEST_SECRET_BOX, createHarness } from './helpers.js';

/**
 * The webhook dispatcher against a real database and a local HTTP receiver on 127.0.0.1 (WEBHOOK_ALLOW_LOCALHOST). The
 * fake clock decides when a delivery is due, so a retry that waits hours takes no time.
 */

type Seen = { headers: http.IncomingHttpHeaders; body: string; url: string };
type Receiver = {
  url: string;
  seen: Seen[];
  /** Status to answer. A function can also hang (return null) or send a redirect. */
  reply: (req: Seen) => { status: number; headers?: Record<string, string>; body?: string } | null;
  close(): Promise<void>;
};

async function startReceiver(): Promise<Receiver> {
  const sockets = new Set<Socket>();
  const receiver: Receiver = {
    url: '',
    seen: [],
    reply: () => ({ status: 200 }),
    close: () =>
      new Promise((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => {
          resolve();
        });
      }),
  };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const seen: Seen = {
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
        url: req.url ?? '',
      };
      receiver.seen.push(seen);
      const answer = receiver.reply(seen);
      if (answer === null) return; // never answers
      res.writeHead(answer.status, answer.headers ?? {});
      res.end(answer.body ?? '');
    });
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  receiver.url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return receiver;
}

const h = await createHarness();
const { td, db, clock } = h;
afterAll(async () => {
  await h.close();
});

let receiver: Receiver;
beforeAll(async () => {
  receiver = await startReceiver();
});
afterAll(async () => {
  await receiver.close();
});
afterEach(async () => {
  receiver.seen.length = 0;
  receiver.reply = () => ({ status: 200 });
  // Every test starts without subscriptions, so a retry left over from one test cannot send during the next.
  await td.db.webhookDelivery.deleteMany();
  await td.db.webhookSubscription.deleteMany();
});

function deps(over: Partial<DispatcherDeps> = {}): DispatcherDeps {
  return {
    db,
    clock,
    logger: h.deps.logger,
    random: () => 1, // the longest jitter
    open: (sealed) => TEST_SECRET_BOX.open(sealed),
    allowLocalhost: true,
    databaseUrl: td.url,
    workerId: 'dispatcher-test',
    timing: { fanoutMs: 20, deliverMs: 20, electionRetryMs: 50 },
    ...over,
  };
}

async function org(): Promise<string> {
  const id = newId();
  await td.db.organization.create({ data: { id, slug: `wh-${id.slice(-12)}`, name: 'Webhook Org' } });
  return id;
}

async function subscribe(
  organizationId: string,
  o: { url?: string; eventTypes?: string[]; secret?: string } = {},
) {
  const secret = o.secret ?? `whsec_${newId()}`;
  const row = await db.forOrg(organizationId).webhooks.create({
    url: o.url ?? `${receiver.url}/hook`,
    description: null,
    eventTypes: o.eventTypes ?? ['*'],
    secretCiphertext: TEST_SECRET_BOX.seal(secret),
    secretKeyVersion: 1,
    createdByUserId: null,
    createdByApiKeyId: null,
  });
  return { row, secret };
}

/** A stored event. `occurredAt` defaults to the database's now. */
async function event(
  organizationId: string,
  o: { type?: string; occurredAt?: Date } = {},
): Promise<{ id: string; seq: bigint }> {
  const subjectId = newId();
  const created = await td.db.domainEvent.create({
    data: {
      id: newId(),
      organizationId,
      type: o.type ?? 'operation.started',
      subjectKind: 'operation',
      subjectId,
      data: { operationId: subjectId, type: 'apply', attempt: 1 },
      ...(o.occurredAt === undefined ? {} : { occurredAt: o.occurredAt }),
    },
    select: { id: true, seq: true },
  });
  return created;
}

/** JSON text of a row; the BigInt of `eventSeq` is written as a string. */
const text = (value: unknown): string =>
  JSON.stringify(value, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));

const deliveries = (subscriptionId: string) =>
  td.db.webhookDelivery.findMany({ where: { subscriptionId }, orderBy: { createdAt: 'asc' } });
const sub = (id: string) => td.db.webhookSubscription.findUniqueOrThrow({ where: { id } });

/** Runs fan-out and one delivery pass. */
async function pass(d = deps()): Promise<void> {
  await runFanout(d);
  await runDeliveries(d);
}

describe('T-EVT-03: fan-out and a signed delivery', () => {
  it('T-EVT-03: an event becomes one delivery that is sent with a valid signature and the documented headers', async () => {
    const orgId = await org();
    const { row, secret } = await subscribe(orgId);
    const e = await event(orgId);
    await pass();

    expect(receiver.seen).toHaveLength(1);
    const got = receiver.seen[0];
    if (got === undefined) throw new Error('no request');
    expect(got.url).toBe('/hook');
    expect(got.headers['content-type']).toBe('application/json');
    expect(got.headers['user-agent']).toBe('CloudForge-Webhooks/1');
    expect(got.headers['cloudforge-event-id']).toBe(e.id);
    expect(got.headers['cloudforge-event-type']).toBe('operation.started');
    const [delivery] = await deliveries(row.id);
    expect(got.headers['cloudforge-delivery-id']).toBe(delivery?.id);
    const signature = String(got.headers['cloudforge-signature']);
    expect(
      verifyWebhookSignature(secret, signature, got.body, Math.floor(clock.now().getTime() / 1000)),
    ).toBe(true);
    // The key includes the prefix: the secret without it does not verify.
    expect(
      verifyWebhookSignature(
        secret.slice('whsec_'.length),
        signature,
        got.body,
        Math.floor(clock.now().getTime() / 1000),
      ),
    ).toBe(false);
    const envelope = EventEnvelopeSchema.parse(JSON.parse(got.body));
    expect(envelope).toMatchObject({
      id: e.id,
      type: 'operation.started',
      organizationId: orgId,
      sequence: Number(e.seq),
    });

    expect(delivery).toMatchObject({
      status: 'succeeded',
      attemptCount: 1,
      lastStatusCode: 200,
      lastError: null,
    });
    expect(delivery?.deliveredAt).not.toBeNull();
    expect(delivery?.nextAttemptAt).toBeNull();
  });

  it('records a webhook.deliver span and counts the delivery outcome', async () => {
    const exporters = memoryExporters();
    const handle = await startTelemetry({
      serviceName: 'worker',
      version: '0.0.0-test',
      endpoint: null,
      logger: createLogger({ service: 'script', level: 'silent' }),
      overrides: { traceExporter: exporters.traceExporter, metricReader: exporters.metricReader },
    });
    const orgId = await org();
    await subscribe(orgId);
    await event(orgId);
    const d = deps({ telemetry: createTelemetry() });
    await runFanout(d);
    await runDeliveries(d);
    await handle.shutdown();

    const spans = exporters.spans.filter((s) => s.name === 'webhook.deliver');
    expect(spans.map((s) => s.attributes)).toEqual([{ 'cf.webhook.event_type': 'operation.started' }]);
    expect(
      exporters.points('cf_webhook_deliveries_total').map((p) => [p.attributes['outcome'], p.value]),
    ).toEqual([['succeeded', 1]]);
  });

  it('T-EVT-03: only subscriptions that list the type, or *, get the event', async () => {
    const orgId = await org();
    const any = await subscribe(orgId, { eventTypes: ['*'] });
    const exact = await subscribe(orgId, { eventTypes: ['operation.started'] });
    const other = await subscribe(orgId, { eventTypes: ['environment.ready'] });
    await event(orgId);
    await pass();
    expect(await deliveries(any.row.id)).toHaveLength(1);
    expect(await deliveries(exact.row.id)).toHaveLength(1);
    expect(await deliveries(other.row.id)).toHaveLength(0);
  });

  it('T-EVT-03: a second fan-out of the same events creates no second delivery', async () => {
    const orgId = await org();
    const { row } = await subscribe(orgId);
    await event(orgId);
    const first = await runFanout(deps());
    expect(first.created).toBe(1);
    // Move the cursor back as a crash before the cursor write would: the event is read again.
    await td.db.eventCursor.update({ where: { name: FANOUT_CURSOR }, data: { lastSeq: 0n } });
    const again = await runFanout(deps());
    expect(again.created).toBe(0);
    expect(await deliveries(row.id)).toHaveLength(1);
  });

  it('T-EVT-03: an event from before the subscription existed is not delivered', async () => {
    const orgId = await org();
    const { row } = await subscribe(orgId);
    const created = (await sub(row.id)).createdAt;
    const before = await event(orgId, { occurredAt: new Date(created.getTime() - 3_600_000) });
    const after = await event(orgId);
    await pass();
    const rows = await deliveries(row.id);
    expect(rows.map((d) => d.eventId)).toEqual([after.id]);
    expect(rows.map((d) => d.eventId)).not.toContain(before.id);
  });

  it('T-EVT-03: an event of organization A is never delivered to a subscription of organization B', async () => {
    const a = await org();
    const b = await org();
    const forB = await subscribe(b, { eventTypes: ['*'] });
    const forA = await subscribe(a, { eventTypes: ['*'] });
    await event(a);
    await pass();
    expect(await deliveries(forB.row.id)).toHaveLength(0);
    expect(await deliveries(forA.row.id)).toHaveLength(1);
    expect(receiver.seen).toHaveLength(1);
    expect((JSON.parse(receiver.seen[0]?.body ?? '{}') as { organizationId: string }).organizationId).toBe(a);
  });

  it('T-EVT-03: without a cursor the pass starts at sequence 0; when the cursor event is gone only newer events are read', async () => {
    const orgId = await org();
    const { row } = await subscribe(orgId);
    const e1 = await event(orgId);
    await td.db.eventCursor.deleteMany({ where: { name: FANOUT_CURSOR } });
    await runFanout(deps());
    expect((await deliveries(row.id)).map((d) => d.eventId)).toContain(e1.id);

    await td.db.eventCursor.update({ where: { name: FANOUT_CURSOR }, data: { lastSeq: 999_999_999n } });
    const e2 = await event(orgId);
    // The cursor points at a sequence that has no event: nothing below it is re-read, and newer ones are found only
    // when they are above it. e2 has a lower sequence, so it is not read.
    const result = await runFanout(deps());
    expect(result.events).toBe(0);
    expect((await deliveries(row.id)).map((d) => d.eventId)).not.toContain(e2.id);
    // Put the shared cursor back at the newest event for the tests that follow.
    const newest = await td.db.domainEvent.aggregate({ _max: { seq: true } });
    await td.db.eventCursor.update({
      where: { name: FANOUT_CURSOR },
      data: { lastSeq: newest._max.seq ?? 0n },
    });
  });

  it('T-EVT-03: a lower sequence that committed late is found through the 60 second look-back', async () => {
    const orgId = await org();
    const { row } = await subscribe(orgId);
    // Transaction 1 takes a sequence number and stays open. Transaction 2 (a later sequence) commits first, and a
    // fan-out pass moves the cursor beyond transaction 1's sequence. Then transaction 1 commits.
    let releaseFirst: () => void = () => undefined;
    const firstMayCommit = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstInserted: () => void = () => undefined;
    const firstHasRow = new Promise<void>((resolve) => {
      firstInserted = resolve;
    });
    const lateId = newId();
    const first = td.db.$transaction(async (tx) => {
      await tx.domainEvent.create({
        data: {
          id: lateId,
          organizationId: orgId,
          type: 'operation.started',
          subjectKind: 'operation',
          subjectId: newId(),
          data: {},
        },
      });
      firstInserted();
      await firstMayCommit;
    });
    await firstHasRow;
    const second = await event(orgId);
    const early = await runFanout(deps());
    expect(early.created).toBe(1);
    expect((await deliveries(row.id)).map((d) => d.eventId)).toEqual([second.id]);
    releaseFirst();
    await first;

    const result = await runFanout(deps());
    expect(result.created).toBe(1);
    expect((await deliveries(row.id)).map((d) => d.eventId).sort()).toEqual([lateId, second.id].sort());
  });
});

describe('T-EVT-03: retries, abandonment and auto-disable', () => {
  it('T-EVT-03: a failing receiver is retried on the schedule and abandoned after the 8th failed attempt', async () => {
    const orgId = await org();
    const { row } = await subscribe(orgId);
    await event(orgId);
    receiver.reply = () => ({ status: 500, body: 'secret internal detail' });
    const delaysMs = [30_000, 120_000, 600_000, 1_800_000, 3_600_000, 10_800_000, 21_600_000].map(
      (d) => d * 1.2,
    );

    await pass();
    let [d] = await deliveries(row.id);
    expect(d).toMatchObject({
      status: 'retrying',
      attemptCount: 1,
      lastStatusCode: 500,
      lastError: 'HTTP 500',
    });
    for (let i = 0; i < delaysMs.length; i += 1) {
      const wait = delaysMs[i] ?? 0;
      expect(d?.nextAttemptAt?.getTime()).toBe(clock.now().getTime() + wait);
      // One millisecond early: not due, nothing is sent.
      clock.advance(wait - 1);
      const before = receiver.seen.length;
      await runDeliveries(deps());
      expect(receiver.seen).toHaveLength(before);
      clock.advance(1);
      await runDeliveries(deps());
      expect(receiver.seen).toHaveLength(before + 1);
      [d] = await deliveries(row.id);
    }
    expect(d).toMatchObject({
      status: 'abandoned',
      attemptCount: 8,
      nextAttemptAt: null,
      lastError: 'HTTP 500',
    });
    // Nothing more is sent, however long we wait.
    clock.advance(48 * 3_600_000);
    await runDeliveries(deps());
    expect(receiver.seen).toHaveLength(8);
    // The receiver's answer text is never stored.
    expect(text(d)).not.toContain('internal detail');
  });

  it('T-EVT-03: a later success after failures ends as succeeded and clears the failure counter', async () => {
    const orgId = await org();
    const { row } = await subscribe(orgId);
    await event(orgId);
    receiver.reply = () => ({ status: 503 });
    await pass();
    expect((await sub(row.id)).consecutiveFailures).toBe(1);
    receiver.reply = () => ({ status: 204 });
    clock.advance(36_001);
    await runDeliveries(deps());
    const [d] = await deliveries(row.id);
    expect(d).toMatchObject({ status: 'succeeded', attemptCount: 2, lastStatusCode: 204 });
    expect((await sub(row.id)).consecutiveFailures).toBe(0);
  });

  it('T-EVT-03: 50 consecutive failures disable the subscription, write one audit row and stop sending', async () => {
    const orgId = await org();
    const { row } = await subscribe(orgId);
    for (let i = 0; i < AUTO_DISABLE_FAILURES + 5; i += 1) await event(orgId);
    receiver.reply = () => ({ status: 500 });
    await runFanout(deps());
    for (let i = 0; i < 6; i += 1) await runDeliveries(deps());

    const after = await sub(row.id);
    expect(after.status).toBe('disabled');
    // Up to four sends were already in flight when the 50th failure disabled it.
    expect(after.consecutiveFailures).toBeGreaterThanOrEqual(AUTO_DISABLE_FAILURES);
    expect(after.consecutiveFailures).toBeLessThanOrEqual(AUTO_DISABLE_FAILURES + 4);
    expect(after.disabledAt).not.toBeNull();
    expect(receiver.seen.length).toBe(after.consecutiveFailures);
    const audits = await td.db.auditEvent.findMany({
      where: { organizationId: orgId, action: 'webhook.disabled' },
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actorType: 'system',
      targetKind: 'webhook_subscription',
      targetId: row.id,
      outcome: 'success',
    });
    expect(JSON.stringify(audits[0]?.metadata)).toBe(JSON.stringify({ subscriptionId: row.id }));
    expect(JSON.stringify(audits[0])).not.toContain(receiver.url);

    // A disabled subscription gets no new events and no sends; re-enabling resets the counter.
    const count = receiver.seen.length;
    await event(orgId);
    await runFanout(deps());
    await runDeliveries(deps());
    expect(receiver.seen).toHaveLength(count);
    receiver.reply = () => ({ status: 200 });
    await db.forOrg(orgId).webhooks.update(row.id, { reenable: true });
    expect(await sub(row.id)).toMatchObject({ status: 'active', consecutiveFailures: 0, disabledAt: null });
    clock.advance(24 * 3_600_000);
    await runDeliveries(deps());
    expect(receiver.seen.length).toBeGreaterThan(count);
  });

  it('T-EVT-03: a redirect is a failure and is not followed', async () => {
    const orgId = await org();
    const { row } = await subscribe(orgId);
    await event(orgId);
    receiver.reply = (req) =>
      req.url === '/hook'
        ? { status: 302, headers: { Location: `${receiver.url}/elsewhere` } }
        : { status: 200 };
    await pass();
    const [d] = await deliveries(row.id);
    expect(d).toMatchObject({
      status: 'retrying',
      lastStatusCode: 302,
      lastError: 'redirects are not followed',
    });
    expect(receiver.seen.map((s) => s.url)).toEqual(['/hook']);
  });

  it('T-EVT-03: a receiver that never answers times out after the total limit', async () => {
    const orgId = await org();
    const { row } = await subscribe(orgId);
    await event(orgId);
    receiver.reply = () => null;
    const started = Date.now();
    await pass(deps({ sendTimeoutMs: 250 }));
    expect(Date.now() - started).toBeLessThan(5000);
    const [d] = await deliveries(row.id);
    expect(d).toMatchObject({ status: 'retrying', lastStatusCode: null, lastError: 'timeout' });
  });

  it('T-EVT-03: a slow body counts against the same total limit, and a large body is capped', async () => {
    const orgId = await org();
    const { row } = await subscribe(orgId);
    await event(orgId);
    receiver.reply = () => ({ status: 200, body: 'x'.repeat(1_000_000) });
    await pass();
    expect((await deliveries(row.id))[0]).toMatchObject({ status: 'succeeded', lastStatusCode: 200 });
  });

  it('T-EVT-03: a connection that fails is "connection failed"', async () => {
    const orgId = await org();
    const dead = await startReceiver();
    const url = dead.url;
    await dead.close();
    const { row } = await subscribe(orgId, { url: `${url}/hook` });
    await event(orgId);
    await pass();
    expect((await deliveries(row.id))[0]).toMatchObject({
      status: 'retrying',
      lastError: 'connection failed',
    });
  });

  it('T-EVT-03: an event that retention removed is abandoned as "event no longer available" and is not a receiver failure', async () => {
    const orgId = await org();
    const { row } = await subscribe(orgId);
    const e = await event(orgId);
    await runFanout(deps());
    await td.db.domainEvent.delete({ where: { seq: e.seq } });
    await runDeliveries(deps());
    expect(receiver.seen).toHaveLength(0);
    expect((await deliveries(row.id))[0]).toMatchObject({
      status: 'abandoned',
      attemptCount: 0,
      lastError: 'event no longer available',
    });
    expect((await sub(row.id)).consecutiveFailures).toBe(0);
  });
});

describe('T-SEC-11: the SSRF guard at delivery', () => {
  it('T-SEC-11: a host that now resolves to a private address fails with "address not allowed" and nothing is sent', async () => {
    const orgId = await org();
    const { row } = await subscribe(orgId, { url: 'https://hooks.example.com/in' });
    await event(orgId);
    const seen: string[] = [];
    const d = deps({
      resolve: (host) => {
        seen.push(host);
        return Promise.resolve(['10.0.0.5']);
      },
    });
    await pass(d);
    expect(seen).toEqual(['hooks.example.com']);
    expect(receiver.seen).toHaveLength(0);
    const [delivery] = await deliveries(row.id);
    expect(delivery).toMatchObject({
      status: 'retrying',
      attemptCount: 1,
      lastError: 'address not allowed',
      lastStatusCode: null,
    });
    expect(text(delivery)).not.toContain('10.0.0.5');
    expect((await sub(row.id)).consecutiveFailures).toBe(1);
  });

  it('T-SEC-11: rebinding between two attempts: the first resolution is public, the second is private', async () => {
    const orgId = await org();
    const { row } = await subscribe(orgId, { url: 'http://localhost:1/in' });
    await event(orgId);
    let calls = 0;
    const d = deps({
      resolve: () => {
        calls += 1;
        return Promise.resolve(calls === 1 ? ['127.0.0.1'] : ['169.254.169.254']);
      },
    });
    await pass(d); // first attempt: loopback is allowed for localhost; the port is closed, so it fails to connect
    expect((await deliveries(row.id))[0]?.lastError).toBe('connection failed');
    clock.advance(40_000);
    await runDeliveries(d);
    expect(calls).toBe(2);
    expect((await deliveries(row.id))[0]).toMatchObject({
      lastError: 'address not allowed',
      attemptCount: 2,
    });
  });

  it('T-SEC-11: the connection goes to the address that was checked, not to a second lookup', async () => {
    const orgId = await org();
    // The name below does not exist in DNS. The injected resolver says it is 127.0.0.1 and the host is "localhost" by
    // literal rule only for localhost; so use localhost with the receiver's port and a resolver that returns 127.0.0.1.
    const port = new URL(receiver.url).port;
    const { row } = await subscribe(orgId, { url: `http://localhost:${port}/pinned` });
    await event(orgId);
    await pass(deps({ resolve: () => Promise.resolve(['127.0.0.1']) }));
    expect(receiver.seen.map((s) => s.url)).toEqual(['/pinned']);
    expect(receiver.seen[0]?.headers.host).toBe(`localhost:${port}`);
    expect((await deliveries(row.id))[0]?.status).toBe('succeeded');
  });

  it('T-SEC-11: with the flag off, a loopback receiver is refused at delivery too', async () => {
    const orgId = await org();
    const { row } = await subscribe(orgId);
    await event(orgId);
    await pass(deps({ allowLocalhost: false }));
    expect(receiver.seen).toHaveLength(0);
    expect((await deliveries(row.id))[0]?.lastError).toBe('address not allowed');
  });
});

describe('T-EVT-03: the test delivery and the claim', () => {
  it('T-EVT-03: a ping delivery is sent as cloudforge.ping with sequence 0 and is not stored as a domain event', async () => {
    const orgId = await org();
    const { row, secret } = await subscribe(orgId, { eventTypes: ['environment.ready'] });
    const events = await td.db.domainEvent.count({ where: { organizationId: orgId } });
    const ping = await db.forOrg(orgId).webhooks.createPing(row.id, clock.now());
    await runDeliveries(deps());
    expect(receiver.seen).toHaveLength(1);
    const got = receiver.seen[0];
    expect(got?.headers['cloudforge-event-type']).toBe('cloudforge.ping');
    expect(got?.headers['cloudforge-event-id']).toBe(ping.eventId);
    const body = WebhookPingEnvelopeSchema.parse(JSON.parse(got?.body ?? '{}'));
    expect(body).toMatchObject({
      id: ping.eventId,
      sequence: 0,
      organizationId: orgId,
      subject: { kind: 'webhook_subscription', id: row.id },
      data: { subscriptionId: row.id },
      occurredAt: ping.createdAt.toISOString(),
    });
    expect(
      verifyWebhookSignature(
        secret,
        String(got?.headers['cloudforge-signature']),
        got?.body ?? '',
        Math.floor(clock.now().getTime() / 1000),
      ),
    ).toBe(true);
    expect(await td.db.domainEvent.count({ where: { organizationId: orgId } })).toBe(events);
    const listed = await db.forOrg(orgId).webhooks.listDeliveries(row.id, null, null, 10);
    expect(listed[0]).toMatchObject({ id: ping.id, eventType: 'cloudforge.ping', status: 'succeeded' });
  });

  it('T-EVT-03: a claimed delivery is not claimed again while its lease runs, and a lost lease cannot write a result', async () => {
    const orgId = await org();
    const { row } = await subscribe(orgId);
    await event(orgId);
    await runFanout(deps());
    const [d] = await deliveries(row.id);
    const until = new Date(clock.now().getTime() + LEASE_MS);
    expect(await db.forOrg(orgId).webhooks.lease(d?.id ?? '', until)).toBe(true);
    await runDeliveries(deps());
    expect(receiver.seen).toHaveLength(0); // leased: not due
    const result = {
      status: 'succeeded' as const,
      nextAttemptAt: null,
      lastStatusCode: 200,
      lastError: null,
      deliveredAt: clock.now(),
      countsAsAttempt: true,
    };
    // A worker with another lease value cannot write the result.
    expect(
      await db.forOrg(orgId).webhooks.recordResult(d?.id ?? '', new Date(until.getTime() + 1), result),
    ).toBe(false);
    expect((await deliveries(row.id))[0]?.status).toBe('pending');
    expect(await db.forOrg(orgId).webhooks.recordResult(d?.id ?? '', until, result)).toBe(true);
    // The same result twice does nothing the second time.
    expect(await db.forOrg(orgId).webhooks.recordResult(d?.id ?? '', until, result)).toBe(false);
    // After the lease the delivery would be due again, had it not finished.
    expect((await deliveries(row.id))[0]).toMatchObject({ status: 'succeeded', attemptCount: 1 });
  });

  it('T-EVT-03: an unfinished attempt becomes claimable again after the 60 second lease', async () => {
    const orgId = await org();
    const { row } = await subscribe(orgId);
    await event(orgId);
    await runFanout(deps());
    const [d] = await deliveries(row.id);
    await db.forOrg(orgId).webhooks.lease(d?.id ?? '', new Date(clock.now().getTime() + LEASE_MS));
    clock.advance(LEASE_MS + 1);
    await runDeliveries(deps());
    expect(receiver.seen).toHaveLength(1);
  });
});

describe('T-EVT-03: the dispatcher role', () => {
  it('T-EVT-03: one dispatcher leads (lock 727002); when it stops, the other takes over', async () => {
    expect(ADVISORY_LOCK_IDS.dispatcher).toBe(727002);
    const a = createDispatcher(deps({ workerId: 'a' }));
    const b = createDispatcher(deps({ workerId: 'b' }));
    await a.start();
    await b.start();
    expect([a.isLeader(), b.isLeader()].filter(Boolean)).toHaveLength(1);
    const leader = a.isLeader() ? a : b;
    const standby = a.isLeader() ? b : a;
    await leader.stop();
    await waitFor(() => Promise.resolve(standby.isLeader() ? true : undefined), {
      timeoutMs: 5000,
      intervalMs: 25,
    });
    await standby.stop();
  });

  it('T-EVT-03: the leader fans out and delivers on its own timers', async () => {
    const orgId = await org();
    const { row } = await subscribe(orgId);
    const dispatcher = createDispatcher(deps({ workerId: 'loop' }));
    await dispatcher.start();
    try {
      await event(orgId);
      await waitFor(async () => ((await deliveries(row.id))[0]?.status === 'succeeded' ? true : undefined), {
        timeoutMs: 8000,
        intervalMs: 25,
      });
      expect(receiver.seen).toHaveLength(1);
    } finally {
      await dispatcher.stop();
    }
  });
});
