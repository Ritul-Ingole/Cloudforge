import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { EventEnvelopeSchema } from '@cloudforge/contracts';
import type { EventEnvelope } from '@cloudforge/contracts';
import { newId } from '@cloudforge/core';
import request from 'supertest';
import { buildApp } from '../../src/app.js';
import { createSseHub } from '../../src/sse/hub.js';
import type { SseHub, SseHubDeps } from '../../src/sse/hub.js';
import { WEB_ORIGIN } from './harness.js';
import type { Harness } from './harness.js';

/** A listening API on a random port with its own started hub (the shared harness app has an idle one). */
export type StreamServer = {
  url: string;
  hub: SseHub;
  /** Stops the hub (ends open streams), then the server. Safe to call twice. */
  close(): Promise<void>;
};

export async function startStreamServer(
  h: Harness,
  opts: Partial<
    Pick<
      SseHubDeps,
      'maxConnections' | 'perUserLimit' | 'heartbeatMs' | 'maxBufferBytes' | 'listenerBackoffMs'
    >
  > = {},
): Promise<StreamServer> {
  const hub = createSseHub({
    db: h.deps.db,
    databaseUrl: h.td.url,
    logger: h.deps.logger,
    maxConnections: opts.maxConnections ?? 200,
    ...(opts.perUserLimit === undefined ? {} : { perUserLimit: opts.perUserLimit }),
    ...(opts.heartbeatMs === undefined ? {} : { heartbeatMs: opts.heartbeatMs }),
    ...(opts.maxBufferBytes === undefined ? {} : { maxBufferBytes: opts.maxBufferBytes }),
    ...(opts.listenerBackoffMs === undefined ? {} : { listenerBackoffMs: opts.listenerBackoffMs }),
  });
  await hub.start();
  const app = buildApp({ ...h.deps, sseHub: hub });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  let closed = false;
  return {
    url: `http://127.0.0.1:${String(port)}`,
    hub,
    async close() {
      if (closed) return;
      closed = true;
      await hub.stop();
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}

/** The `Cookie` header of a signed-in dev user (through the real dev-login route). */
export async function sessionCookie(h: Harness, email: string): Promise<string> {
  const res = await request(h.app).post('/v1/auth/dev-login').set('Origin', WEB_ORIGIN).send({ email });
  const header: unknown = res.headers['set-cookie'];
  const list = Array.isArray(header) ? (header as string[]) : [];
  const token = /^cf_session=([^;]+)/.exec(list[0] ?? '')?.[1];
  if (token === undefined) throw new Error(`dev login failed for ${email}: ${String(res.status)}`);
  return `cf_session=${token}`;
}

export type SseFrame = {
  id?: string;
  event?: string;
  data?: string;
  /** `: ping` and other comment lines. */
  comment?: string;
  retry?: string;
  /** When the frame was parsed (`Date.now()`). */
  at: number;
  raw: string;
};

/** What a stream request answered. A refused connection has `status !== 200` and a JSON `body`. */
export type SseClient = {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: unknown;
  frames: SseFrame[];
  /** Frames with `event: <type>` other than `resync`, parsed as envelopes, in arrival order. */
  events(): { envelope: EventEnvelope; at: number }[];
  pings(): number;
  resyncs(): number;
  /** Sequences received, in arrival order. */
  sequences(): number[];
  ended(): boolean;
  waitUntil(predicate: () => boolean, timeoutMs?: number): Promise<void>;
  close(): void;
};

export async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`waitUntil timed out after ${String(timeoutMs)} ms`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function parseFrame(raw: string, at: number): SseFrame {
  const frame: SseFrame = { raw, at };
  for (const line of raw.split('\n')) {
    if (line.startsWith(':')) frame.comment = line.slice(1).trim();
    else if (line.startsWith('id: ')) frame.id = line.slice(4);
    else if (line.startsWith('event: ')) frame.event = line.slice(7);
    else if (line.startsWith('data: ')) frame.data = line.slice(6);
    else if (line.startsWith('retry: ')) frame.retry = line.slice(7);
  }
  return frame;
}

/** A minimal SSE client over `http`. Resolves when the response head arrives. */
export function openStream(
  baseUrl: string,
  path: string,
  opts: { cookie?: string; bearer?: string; lastEventId?: string; paused?: boolean } = {},
): Promise<SseClient> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { Accept: 'text/event-stream' };
    if (opts.cookie !== undefined) headers['Cookie'] = opts.cookie;
    if (opts.bearer !== undefined) headers['Authorization'] = `Bearer ${opts.bearer}`;
    if (opts.lastEventId !== undefined) headers['Last-Event-ID'] = opts.lastEventId;
    const req = http.get(`${baseUrl}${path}`, { headers }, (res) => {
      const frames: SseFrame[] = [];
      let buffer = '';
      let ended = false;
      let body: unknown = null;
      const streaming = res.statusCode === 200;
      res.setEncoding('utf8');
      if (opts.paused === true) res.pause();
      res.on('data', (chunk: string) => {
        buffer += chunk;
        if (!streaming) return;
        for (;;) {
          const cut = buffer.indexOf('\n\n');
          if (cut < 0) break;
          const raw = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 2);
          frames.push(parseFrame(raw, Date.now()));
        }
      });
      const done = (): void => {
        ended = true;
        if (!streaming) {
          try {
            body = JSON.parse(buffer);
          } catch {
            body = buffer;
          }
        }
      };
      res.on('end', done);
      res.on('close', done);
      res.on('error', () => {
        ended = true;
      });
      const client: SseClient = {
        status: res.statusCode ?? 0,
        headers: res.headers,
        get body() {
          return body;
        },
        frames,
        events: () =>
          frames
            .filter((f) => f.event !== undefined && f.event !== 'resync' && f.data !== undefined)
            .map((f) => ({ envelope: EventEnvelopeSchema.parse(JSON.parse(f.data ?? '{}')), at: f.at })),
        pings: () => frames.filter((f) => f.comment === 'ping').length,
        resyncs: () => frames.filter((f) => f.event === 'resync').length,
        sequences: () => client.events().map((e) => e.envelope.sequence),
        ended: () => ended,
        waitUntil: (predicate, timeoutMs) => waitUntil(predicate, timeoutMs),
        close: () => {
          req.destroy();
        },
      };
      if (streaming) {
        resolve(client);
      } else {
        // A refusal is a normal JSON response: wait for its body before resolving.
        res.on('end', () => {
          resolve(client);
        });
      }
    });
    req.on('error', (err) => {
      reject(err);
    });
  });
}

type EventInput = {
  organizationId: string;
  environmentId?: string | null;
  occurredAt?: Date;
  type?: string;
};

function eventRow(e: EventInput) {
  const environmentId = e.environmentId ?? null;
  return {
    id: newId(),
    organizationId: e.organizationId,
    type: e.type ?? 'environment.deleted',
    subjectKind: 'environment',
    subjectId: environmentId ?? newId(),
    environmentId,
    ...(e.occurredAt === undefined ? {} : { occurredAt: e.occurredAt }),
    data: { environmentId: environmentId ?? newId() },
  };
}

type EventDb = Harness['td']['db'];

/** Inserts one event (the trigger notifies) and returns its sequence. */
export async function insertEvent(db: EventDb, e: EventInput): Promise<number> {
  const row = await db.domainEvent.create({ data: eventRow(e) });
  return Number(row.seq);
}

/** Inserts `count` events in one statement and returns their sequences in order. */
export async function insertEvents(db: EventDb, count: number, e: EventInput): Promise<number[]> {
  const rows = Array.from({ length: count }, () => eventRow(e));
  await db.domainEvent.createMany({ data: rows });
  const stored = await db.domainEvent.findMany({
    where: { id: { in: rows.map((r) => r.id) } },
    orderBy: { seq: 'asc' },
    select: { seq: true },
  });
  return stored.map((r) => Number(r.seq));
}
