import { EVENT_DATA_SCHEMAS, ErrorEnvelopeSchema } from '@cloudforge/contracts';
import { newId } from '@cloudforge/core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';
import { setupOrg } from './helpers/people.js';
import {
  insertEvent,
  insertEvents,
  openStream,
  sessionCookie,
  startStreamServer,
  waitUntil,
} from './helpers/sse.js';
import type { SseClient, StreamServer } from './helpers/sse.js';

const h = await createHarness();
const t = await setupOrg(h, 'stm');
const db = h.td.db;

const servers: StreamServer[] = [];
const clients: SseClient[] = [];
let ownerCookie = '';
let viewerCookie = '';
let adminCookie = '';
let strangerCookie = '';

beforeAll(async () => {
  ownerCookie = await sessionCookie(h, 'owner@stm.test');
  viewerCookie = await sessionCookie(h, 'viewer@stm.test');
  adminCookie = await sessionCookie(h, 'admin@stm.test');
  strangerCookie = await sessionCookie(h, 'stranger@stm.test');
});
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  await Promise.all(servers.splice(0).map((s) => s.close()));
});
afterAll(async () => {
  await h.close();
});

async function server(opts: Parameters<typeof startStreamServer>[1] = {}): Promise<StreamServer> {
  const s = await startStreamServer(h, opts);
  servers.push(s);
  return s;
}
async function connect(
  s: StreamServer,
  path: string,
  o: Parameters<typeof openStream>[2],
): Promise<SseClient> {
  const c = await openStream(s.url, path, o);
  clients.push(c);
  return c;
}

let slugCounter = 0;
/** A new organization (so no event of another test is within the replay lookback). */
async function newOrg() {
  slugCounter += 1;
  const org = await h.seedOrg(`stm-${String(slugCounter)}`, [
    { userId: t.owner.id, role: 'owner' },
    { userId: t.admin.id, role: 'admin' },
    { userId: t.viewer.id, role: 'viewer' },
  ]);
  return { id: org.id, stream: `/v1/orgs/${org.id}/stream` };
}

const errorCode = (body: unknown): string => ErrorEnvelopeSchema.parse(body).error.code;
const received = (c: SseClient, n: number) => c.waitUntil(() => c.events().length >= n);

describe('T-EVT-02: live delivery', () => {
  it('opens with retry: 3000 and the documented headers, then delivers events in sequence order', async () => {
    const org = await newOrg();
    const s = await server();
    const c = await connect(s, org.stream, { cookie: ownerCookie });
    expect(c.status).toBe(200);
    expect(c.headers['content-type']).toContain('text/event-stream');
    expect(c.headers['cache-control']).toBe('no-cache, no-transform');
    expect(c.headers['x-accel-buffering']).toBe('no');
    expect(c.headers['connection']).toBe('keep-alive');
    await c.waitUntil(() => c.frames.length >= 1);
    expect(c.frames[0]?.retry).toBe('3000');

    const sent: number[] = [];
    for (let i = 0; i < 5; i += 1) sent.push(await insertEvent(db, { organizationId: org.id }));
    await received(c, 5);
    expect(c.sequences()).toEqual(sent);
    const first = c.frames.find((f) => f.event !== undefined);
    expect(first?.id).toBe(String(sent[0]));
    expect(first?.event).toBe('environment.deleted');
  });

  it('sends a heartbeat comment at the configured interval', async () => {
    const org = await newOrg();
    const s = await server({ heartbeatMs: 40 });
    const c = await connect(s, org.stream, { cookie: ownerCookie });
    await c.waitUntil(() => c.pings() >= 3, 3000);
    expect(c.frames.filter((f) => f.comment === 'ping').every((f) => f.raw === ': ping')).toBe(true);
  });

  it('an environment filter refuses unknown and invalid ids; the unfiltered stream carries every environment', async () => {
    const org = await newOrg();
    const envA = newId();
    const envB = newId();
    const s = await server();
    const unknown = await connect(s, `${org.stream}?environmentId=${envA}`, { cookie: ownerCookie });
    expect(unknown.status).toBe(404);
    expect(errorCode(unknown.body)).toBe('NOT_FOUND');
    const invalid = await connect(s, `${org.stream}?environmentId=not-a-uuid`, { cookie: ownerCookie });
    expect(invalid.status).toBe(400);
    expect(errorCode(invalid.body)).toBe('VALIDATION_FAILED');
    // Events of two environments in the unfiltered stream: both arrive. (The filter itself is tested with real
    // environments in the worker stream test.)
    const all = await connect(s, org.stream, { cookie: ownerCookie });
    await insertEvent(db, { organizationId: org.id, environmentId: envA });
    await insertEvent(db, { organizationId: org.id, environmentId: envB });
    await received(all, 2);
    expect(all.events().map((e) => e.envelope.environmentId)).toEqual([envA, envB]);
  });
});

describe('T-EVT-02: replay with Last-Event-ID', () => {
  it('sends every missed event in order, never the anchor, and extras only from already received events', async () => {
    const org = await newOrg();
    const s = await server();
    const first = await connect(s, org.stream, { cookie: ownerCookie });
    const seen: number[] = [];
    for (let i = 0; i < 3; i += 1) seen.push(await insertEvent(db, { organizationId: org.id }));
    await received(first, 3);
    const receivedIds = new Set(first.events().map((e) => e.envelope.id));
    first.close();
    await waitUntil(() => s.hub.connectionCount() === 0);

    const missed: number[] = [];
    for (let i = 0; i < 4; i += 1) missed.push(await insertEvent(db, { organizationId: org.id }));
    const anchor = seen[2] ?? 0;
    const again = await connect(s, org.stream, { cookie: ownerCookie, lastEventId: String(anchor) });
    await received(again, missed.length);
    await waitUntil(() => again.events().length >= missed.length);

    const got = again.events();
    const seqs = got.map((e) => e.envelope.sequence);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length); // no duplicates within one connection
    expect(seqs).not.toContain(anchor);
    for (const m of missed) expect(seqs).toContain(m); // every missed event
    for (const e of got) {
      if (missed.includes(e.envelope.sequence)) continue;
      expect(e.envelope.sequence).toBeLessThan(anchor); // an extra is a lower sequence...
      expect(receivedIds.has(e.envelope.id)).toBe(true); // ...that the client already had
    }
    expect(again.resyncs()).toBe(0);
  });

  it('T-EVT-02: a lower sequence that committed late is delivered live and again on replay', async () => {
    const org = await newOrg();
    const s = await server();
    const c = await connect(s, org.stream, { cookie: ownerCookie });

    // Transaction 1 inserts first (lower sequence) but commits after transaction 2.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let inserted!: () => void;
    const hasInserted = new Promise<void>((resolve) => {
      inserted = resolve;
    });
    let lateSeq = 0;
    const lateId = newId();
    const tx1 = db.$transaction(
      async (tx) => {
        const row = await tx.domainEvent.create({
          data: {
            id: lateId,
            organizationId: org.id,
            type: 'environment.deleted',
            subjectKind: 'environment',
            subjectId: newId(),
            data: { environmentId: newId() },
          },
        });
        lateSeq = Number(row.seq);
        inserted();
        await gate;
      },
      { timeout: 20_000 },
    );
    await hasInserted;
    const earlySeq = await insertEvent(db, { organizationId: org.id }); // higher sequence, commits first
    expect(earlySeq).toBeGreaterThan(lateSeq);
    await received(c, 1);
    expect(c.sequences()).toEqual([earlySeq]);

    // A client that saw only the higher sequence disconnects before the late one commits.
    c.close();
    release();
    await tx1;
    // Replay: the anchor is the higher sequence, the late lower one is inside the lookback.
    const again = await connect(s, org.stream, { cookie: ownerCookie, lastEventId: String(earlySeq) });
    await again.waitUntil(() => again.sequences().includes(lateSeq));
    expect(again.sequences()).toEqual([lateSeq]);
    expect(again.events()[0]?.envelope.id).toBe(lateId);
  });

  it('T-EVT-02: live, the late lower sequence arrives after the higher one on an open stream', async () => {
    const org = await newOrg();
    const s = await server();
    const c = await connect(s, org.stream, { cookie: ownerCookie });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let inserted!: () => void;
    const hasInserted = new Promise<void>((resolve) => {
      inserted = resolve;
    });
    let lateSeq = 0;
    const tx1 = db.$transaction(
      async (tx) => {
        const row = await tx.domainEvent.create({
          data: {
            id: newId(),
            organizationId: org.id,
            type: 'environment.deleted',
            subjectKind: 'environment',
            subjectId: newId(),
            data: { environmentId: newId() },
          },
        });
        lateSeq = Number(row.seq);
        inserted();
        await gate;
      },
      { timeout: 20_000 },
    );
    await hasInserted;
    const earlySeq = await insertEvent(db, { organizationId: org.id });
    await received(c, 1);
    release();
    await tx1;
    await received(c, 2);
    expect(c.sequences()).toEqual([earlySeq, lateSeq]);
    expect(lateSeq).toBeLessThan(earlySeq);
  });

  it('T-EVT-02: more than 500 missed events give resync only, and the stream goes on live', async () => {
    const org = await newOrg();
    const anchor = await insertEvent(db, { organizationId: org.id });
    await insertEvents(db, 501, { organizationId: org.id });
    const s = await server();
    const c = await connect(s, org.stream, { cookie: ownerCookie, lastEventId: String(anchor) });
    await c.waitUntil(() => c.resyncs() === 1);
    expect(c.events()).toHaveLength(0); // no partial replay
    const live = await insertEvent(db, { organizationId: org.id });
    await received(c, 1);
    expect(c.sequences()).toEqual([live]);
    expect(c.resyncs()).toBe(1);
    expect(c.frames.find((f) => f.event === 'resync')?.data).toBe('{}');
  });

  it('T-EVT-02: exactly 500 missed events are all replayed, without resync', async () => {
    const org = await newOrg();
    const anchor = await insertEvent(db, { organizationId: org.id });
    const missed = await insertEvents(db, 500, { organizationId: org.id });
    const s = await server();
    const c = await connect(s, org.stream, { cookie: ownerCookie, lastEventId: String(anchor) });
    await c.waitUntil(() => c.events().length >= 500, 10_000);
    expect(c.sequences()).toEqual(missed);
    expect(c.resyncs()).toBe(0);
  });

  it('ignores a Last-Event-ID that is not a positive safe integer, and an anchor that is unknown replays higher sequences only', async () => {
    const org = await newOrg();
    const past = await insertEvent(db, { organizationId: org.id });
    const s = await server();
    const bad = await connect(s, org.stream, { cookie: ownerCookie, lastEventId: 'abc' });
    const zero = await connect(s, org.stream, { cookie: ownerCookie, lastEventId: '0' });
    // Nothing is replayed for an invalid id: a live stream only.
    await new Promise((r) => setTimeout(r, 150));
    expect(bad.events()).toHaveLength(0);
    expect(zero.events()).toHaveLength(0);
    bad.close();
    zero.close();
    // An id that names no event of this organization (here: one that is still unknown) replays what is higher.
    const unknownAnchor = past + 1_000_000;
    const c = await connect(s, org.stream, { cookie: ownerCookie, lastEventId: String(unknownAnchor) });
    await new Promise((r) => setTimeout(r, 150));
    expect(c.events()).toHaveLength(0);
    const next = await insertEvent(db, { organizationId: org.id });
    await received(c, 1);
    expect(c.sequences()).toEqual([next]);
  });

  it('T-EVT-02: events committed while the listener connection was down are delivered after it reconnects', async () => {
    const org = await newOrg();
    const s = await server({ listenerBackoffMs: { initial: 50, max: 200 } });
    const c = await connect(s, org.stream, { cookie: ownerCookie });
    const e1 = await insertEvent(db, { organizationId: org.id });
    await received(c, 1);
    await db.$queryRawUnsafe(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'cloudforge-api-sse' AND pid <> pg_backend_pid()`,
    );
    const e2 = await insertEvent(db, { organizationId: org.id });
    const e3 = await insertEvent(db, { organizationId: org.id });
    await c.waitUntil(() => c.events().length >= 3, 8000);
    expect(c.sequences()).toEqual([e1, e2, e3]);
  });
});

describe('role filtering and tenant isolation', () => {
  it('T-EVT-02: a viewer receives every event of the organization, and the payloads validate against EVENT_DATA_SCHEMAS', async () => {
    const org = await newOrg();
    const s = await server();
    const c = await connect(s, org.stream, { cookie: viewerCookie });
    expect(c.status).toBe(200);
    const envId = newId();
    await insertEvent(db, { organizationId: org.id, environmentId: envId, type: 'environment.deleted' });
    await db.domainEvent.create({
      data: {
        id: newId(),
        organizationId: org.id,
        type: 'environment.expiry_extended',
        subjectKind: 'environment',
        subjectId: envId,
        environmentId: envId,
        data: { environmentId: envId, expiresAt: '2027-01-01T00:00:00.000Z', extensionCount: 1 },
      },
    });
    await received(c, 2);
    for (const { envelope } of c.events()) {
      const schema = EVENT_DATA_SCHEMAS[envelope.type];
      expect(schema.safeParse(envelope.data).success).toBe(true);
      expect(JSON.stringify(envelope)).not.toMatch(/secret|password|token/i);
      expect(envelope.organizationId).toBe(org.id);
    }
  });

  it('T-SEC-01: events of one organization never reach a stream of another, in either direction', async () => {
    const org = await newOrg();
    const s = await server();
    const mine = await connect(s, org.stream, { cookie: ownerCookie });
    const theirs = await connect(s, `/v1/orgs/${t.otherOrg.id}/stream`, { cookie: strangerCookie });
    expect(theirs.status).toBe(200);
    const a = await insertEvent(db, { organizationId: org.id });
    const b = await insertEvent(db, { organizationId: t.otherOrg.id });
    await received(mine, 1);
    await received(theirs, 1);
    await new Promise((r) => setTimeout(r, 150));
    expect(mine.sequences()).toEqual([a]);
    expect(theirs.sequences()).toEqual([b]);
  });

  it('T-SEC-01: a replay never returns events of another organization, even with that organization sequence as the anchor', async () => {
    const org = await newOrg();
    const foreignAnchor = await insertEvent(db, { organizationId: t.otherOrg.id });
    await insertEvents(db, 3, { organizationId: t.otherOrg.id });
    const ours = await insertEvent(db, { organizationId: org.id });
    const s = await server();
    const c = await connect(s, org.stream, { cookie: ownerCookie, lastEventId: String(foreignAnchor) });
    await c.waitUntil(() => c.events().length >= 1);
    await new Promise((r) => setTimeout(r, 150));
    expect(c.sequences()).toEqual([ours]);
  });

  it('T-SEC-01: a user of another organization cannot open the stream (404)', async () => {
    const org = await newOrg();
    const s = await server();
    const c = await connect(s, org.stream, { cookie: strangerCookie });
    expect(c.status).toBe(404);
    expect(errorCode(c.body)).toBe('NOT_FOUND');
    expect(s.hub.connectionCount()).toBe(0);
  });

  it('refuses an anonymous request with 401 before any header of a stream', async () => {
    const org = await newOrg();
    const s = await server();
    const c = await connect(s, org.stream, {});
    expect(c.status).toBe(401);
    expect(c.headers['content-type']).not.toContain('text/event-stream');
  });
});

describe('connection limits', () => {
  it('T-EVT-02: a sixth stream of one user is refused with 429 RATE_LIMITED, and a slot frees on close', async () => {
    const org = await newOrg();
    const s = await server();
    const open: SseClient[] = [];
    for (let i = 0; i < 5; i += 1) open.push(await connect(s, org.stream, { cookie: ownerCookie }));
    expect(open.every((c) => c.status === 200)).toBe(true);
    const refused = await connect(s, org.stream, { cookie: ownerCookie });
    expect(refused.status).toBe(429);
    expect(errorCode(refused.body)).toBe('RATE_LIMITED');
    expect(refused.headers['content-type']).not.toContain('text/event-stream');
    // Another user is not affected.
    const other = await connect(s, org.stream, { cookie: viewerCookie });
    expect(other.status).toBe(200);
    expect(s.hub.connectionCount()).toBe(6);

    open[0]?.close();
    await waitUntil(() => s.hub.connectionCount() === 5);
    const again = await connect(s, org.stream, { cookie: ownerCookie });
    expect(again.status).toBe(200);
  });

  it('T-EVT-02: the instance limit refuses streams of every user (429)', async () => {
    const org = await newOrg();
    const s = await server({ maxConnections: 2 });
    const a = await connect(s, org.stream, { cookie: ownerCookie });
    const b = await connect(s, org.stream, { cookie: viewerCookie });
    const c = await connect(s, org.stream, { cookie: adminCookie });
    expect([a.status, b.status, c.status]).toEqual([200, 200, 429]);
    expect(errorCode(c.body)).toBe('RATE_LIMITED');
    expect(s.hub.connectionCount()).toBe(2);
  });

  it('counts an API key on its own: five streams of a key, the sixth is refused, a user is not', async () => {
    const key = await t.apiKeySecret();
    const s = await server();
    const path = `/v1/orgs/${t.org.id}/stream`;
    const open: SseClient[] = [];
    for (let i = 0; i < 5; i += 1) open.push(await connect(s, path, { bearer: key }));
    expect(open.every((c) => c.status === 200)).toBe(true);
    const refused = await connect(s, path, { bearer: key });
    expect(refused.status).toBe(429);
    const user = await connect(s, path, { cookie: ownerCookie });
    expect(user.status).toBe(200);
  });

  it('releases every slot when clients disconnect, abort at once, or abort during a replay', async () => {
    const org = await newOrg();
    const anchor = await insertEvent(db, { organizationId: org.id });
    await insertEvents(db, 200, { organizationId: org.id });
    const s = await server();
    const normal = await connect(s, org.stream, { cookie: ownerCookie });
    await waitUntil(() => s.hub.connectionCount() === 1);
    normal.close();
    await waitUntil(() => s.hub.connectionCount() === 0);

    for (let i = 0; i < 4; i += 1) {
      // The response head arrives, then the client drops the socket without reading.
      const quick = await connect(s, org.stream, {
        cookie: ownerCookie,
        lastEventId: String(anchor),
        paused: true,
      });
      quick.close();
    }
    await waitUntil(() => s.hub.connectionCount() === 0);
    expect(s.hub.connectionCount()).toBe(0);
  });

  it('closes a client that never reads once its write buffer passes the limit', async () => {
    const org = await newOrg();
    const s = await server({ maxBufferBytes: 64 * 1024 });
    const slow = await connect(s, org.stream, { cookie: ownerCookie, paused: true });
    await waitUntil(() => s.hub.connectionCount() === 1);
    const filler = 'x'.repeat(40_000);
    const rows = Array.from({ length: 200 }, () => ({
      id: newId(),
      organizationId: org.id,
      type: 'environment.deleted',
      subjectKind: 'environment',
      subjectId: newId(),
      data: { environmentId: newId(), filler },
    }));
    await db.domainEvent.createMany({ data: rows });
    await waitUntil(() => s.hub.connectionCount() === 0, 10_000);
    expect(s.hub.connectionCount()).toBe(0);
    slow.close();
  });
});

describe('shutdown', () => {
  it('stopping the hub ends open streams, so the server closes without waiting', async () => {
    const org = await newOrg();
    const s = await server();
    const c = await connect(s, org.stream, { cookie: ownerCookie });
    await waitUntil(() => s.hub.connectionCount() === 1);
    const started = Date.now();
    await s.hub.stop();
    await c.waitUntil(() => c.ended(), 3000);
    expect(s.hub.connectionCount()).toBe(0);
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe('latency smoke (NFR-PERF-03)', () => {
  it('local smoke, not a benchmark: 100 events reach a stream with p95 under 2 s', async () => {
    const org = await newOrg();
    const s = await server();
    const c = await connect(s, org.stream, { cookie: ownerCookie });
    await waitUntil(() => s.hub.connectionCount() === 1);
    const sentAt = new Map<number, number>();
    for (let i = 0; i < 100; i += 1) {
      const started = Date.now();
      const seq = await insertEvent(db, { organizationId: org.id });
      sentAt.set(seq, started);
    }
    await c.waitUntil(() => c.events().length >= 100, 10_000);
    const latencies = c
      .events()
      .map((e) => e.at - (sentAt.get(e.envelope.sequence) ?? e.at))
      .sort((a, b) => a - b);
    const pick = (p: number): number =>
      latencies[Math.min(latencies.length - 1, Math.ceil(p * latencies.length) - 1)] ?? 0;
    const numbers = { events: latencies.length, p50: pick(0.5), p95: pick(0.95), max: latencies.at(-1) ?? 0 };
    // Measured from just before each insert (so it includes the insert and commit) to the frame arriving.
    console.info(
      `LATENCY_SMOKE ${JSON.stringify({ ...numbers, unit: 'ms', taskTargetUnder1s: numbers.p95 < 1000 })}`,
    );
    expect(latencies).toHaveLength(100);
    expect(numbers.p95).toBeLessThan(2000);
  });
});
