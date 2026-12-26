import { AppError, NOOP_TELEMETRY } from '@cloudforge/core';
import type { Logger, Telemetry } from '@cloudforge/core';
import { createPgListener } from '@cloudforge/db';
import type { Db } from '@cloudforge/db';
import { toEventEnvelope } from '../modules/environments/mappers.js';
import { createSseConnection } from './connection.js';
import type { SseConnection, SseConnectionInit } from './connection.js';
import { loadReplay } from './replay.js';

export type SseHub = {
  /** Connects the listener. Rejects when the first connection fails. */
  start(): Promise<void>;
  /** Stops the listener and ends every open stream. */
  stop(): Promise<void>;
  /** A connection with this hub's heartbeat and buffer settings. It is not registered yet. */
  createConnection(
    init: Pick<SseConnectionInit, 'sink' | 'organizationId' | 'principalKey' | 'environmentId'>,
  ): SseConnection;
  /**
   * Registers the connection after the limit checks, in one synchronous step. Throws `RATE_LIMITED`
   * (429) when the instance or the principal is at its limit. The returned function releases the slot; it
   * runs at most once, and also when the connection closes.
   */
  subscribe(conn: SseConnection): () => void;
  connectionCount(): number;
};

export type SseHubDeps = {
  db: Db;
  /** Connection string of the dedicated `LISTEN` connection. */
  databaseUrl: string;
  logger: Logger;
  /** Receives `cf_sse_connections`. */
  telemetry?: Telemetry;
  /** `SSE_MAX_CONNECTIONS` per instance. */
  maxConnections: number;
  /** Open streams per user or API key. Default 5. */
  perUserLimit?: number;
  heartbeatMs?: number;
  maxBufferBytes?: number;
  /** Listener reconnect backoff; tests shorten it. */
  listenerBackoffMs?: { initial: number; max: number };
};

const DEFAULT_PER_USER = 5;
const DEFAULT_HEARTBEAT_MS = 15_000;
const DEFAULT_MAX_BUFFER = 1024 * 1024;
const CHANNEL = 'cf_events';

type Notification = { seq: bigint; organizationId: string };

/** `{ seq, organizationId, environmentId }` from the trigger. Anything else is ignored. */
function parseNotification(payload: string): Notification | null {
  try {
    const raw = JSON.parse(payload) as { seq?: unknown; organizationId?: unknown };
    const seq = raw.seq;
    if (typeof raw.organizationId !== 'string') return null;
    if (typeof seq === 'number' && Number.isSafeInteger(seq) && seq > 0) {
      return { seq: BigInt(seq), organizationId: raw.organizationId };
    }
    if (typeof seq === 'string' && /^[1-9]\d*$/.test(seq)) {
      return { seq: BigInt(seq), organizationId: raw.organizationId };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Fans domain events out to open streams. NOTIFY carries the exact sequence and the organization; the hub
 * loads that one event (organization-scoped) and writes it to the matching connections. It never loads "all
 * after the last sequence", because a lower sequence can commit later. After a listener reconnect it replays
 * each ready connection from its highest sent sequence.
 *
 * Deviation from the task contract: the hub builds its own listener, because the listener needs the hub's
 * callbacks at construction.
 *
 * @see docs/architecture/adr/ADR-0014-realtime-updates.md
 */
export function createSseHub(deps: SseHubDeps): SseHub {
  const perUserLimit = deps.perUserLimit ?? DEFAULT_PER_USER;
  const byOrg = new Map<string, Set<SseConnection>>();
  const perPrincipal = new Map<string, number>();
  let total = 0;
  let chain: Promise<void> = Promise.resolve();

  async function handle(n: Notification): Promise<void> {
    const targets = byOrg.get(n.organizationId);
    if (targets === undefined || targets.size === 0) return;
    await (deps.telemetry ?? NOOP_TELEMETRY).withSpan(
      'sse.fanout',
      { 'cf.sse.connections': targets.size },
      () => fanOut(n, targets),
    );
  }

  async function fanOut(n: Notification, targets: Set<SseConnection>): Promise<void> {
    const row = await deps.db.forOrg(n.organizationId).domainEvents.getBySeq(n.seq);
    if (row === null) {
      deps.logger.warn({ seq: String(n.seq) }, 'sse: notified event not found');
      return;
    }
    const event = toEventEnvelope(row);
    for (const conn of [...targets]) conn.deliver(event);
  }

  function onNotification(channel: string, payload: string): void {
    if (channel !== CHANNEL) return;
    const n = parseNotification(payload);
    if (n === null) {
      deps.logger.warn('sse: ignored a malformed notification');
      return;
    }
    // One at a time, so events reach a connection in notification order.
    chain = chain
      .then(() => handle(n))
      .catch((err: unknown) => {
        deps.logger.error({ err }, 'sse: could not fan out an event');
      });
  }

  async function replayAfterReconnect(conn: SseConnection): Promise<void> {
    if (conn.isClosed() || !conn.isReady()) return;
    const last = conn.highestSent();
    // Nothing sent yet: there is no anchor, so what was missed is unknown. The client refetches.
    if (last === null) {
      conn.resync();
      return;
    }
    const replay = await loadReplay(deps.db, {
      organizationId: conn.organizationId,
      environmentId: conn.environmentId,
      lastSeq: last,
    });
    if (replay.kind === 'resync') conn.resync();
    else conn.replay(replay.events);
  }

  const listener = createPgListener({
    url: deps.databaseUrl,
    channels: [CHANNEL],
    logger: deps.logger,
    applicationName: 'cloudforge-api-sse',
    ...(deps.listenerBackoffMs === undefined ? {} : { backoffMs: deps.listenerBackoffMs }),
    onNotification,
    onReconnect() {
      for (const set of byOrg.values()) {
        for (const conn of [...set]) {
          void replayAfterReconnect(conn).catch((err: unknown) => {
            deps.logger.error({ err }, 'sse: replay after reconnect failed');
            conn.close('destroy');
          });
        }
      }
    },
  });

  return {
    start: () => listener.start(),
    async stop() {
      await listener.stop();
      for (const set of [...byOrg.values()]) for (const conn of [...set]) conn.close('end');
      await chain;
    },
    createConnection: (init) =>
      createSseConnection({
        ...init,
        heartbeatMs: deps.heartbeatMs ?? DEFAULT_HEARTBEAT_MS,
        maxBufferBytes: deps.maxBufferBytes ?? DEFAULT_MAX_BUFFER,
      }),
    subscribe(conn) {
      // Check and register in one synchronous step: two requests cannot both take the last slot.
      const used = perPrincipal.get(conn.principalKey) ?? 0;
      if (total >= deps.maxConnections || used >= perUserLimit) {
        throw new AppError('RATE_LIMITED', 'Too many open event streams.');
      }
      total += 1;
      deps.telemetry?.record('cf_sse_connections', total);
      perPrincipal.set(conn.principalKey, used + 1);
      const set = byOrg.get(conn.organizationId) ?? new Set<SseConnection>();
      set.add(conn);
      byOrg.set(conn.organizationId, set);
      let released = false;
      const release = (): void => {
        if (released) return;
        released = true;
        total -= 1;
        deps.telemetry?.record('cf_sse_connections', total);
        const left = (perPrincipal.get(conn.principalKey) ?? 1) - 1;
        if (left <= 0) perPrincipal.delete(conn.principalKey);
        else perPrincipal.set(conn.principalKey, left);
        set.delete(conn);
        if (set.size === 0) byOrg.delete(conn.organizationId);
      };
      conn.onClose(release);
      return release;
    },
    connectionCount: () => total,
  };
}
