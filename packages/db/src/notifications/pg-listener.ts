import type { Logger } from '@cloudforge/core';
import pg from 'pg';

const CHANNEL_NAME = /^[a-z_][a-z0-9_]*$/;
const DEFAULT_BACKOFF = { initial: 1000, max: 30_000 };

export type PgListenerOptions = {
  url: string;
  channels: string[];
  logger: Logger;
  onNotification(channel: string, payload: string): void;
  /** Called after a reconnect, once every channel is listened to again. Replay missed events here. */
  onReconnect?(): void;
  /** Reconnect delay: starts at `initial`, doubles up to `max`. Defaults to 1 s and 30 s. */
  backoffMs?: { initial: number; max: number };
  /** Shown in `pg_stat_activity`. */
  applicationName?: string;
};

/**
 * `LISTEN` subscriptions on a dedicated connection (not the pool) that reconnects with backoff.
 * `start()` rejects when the first connection fails. After a lost connection it reconnects, listens
 * again and calls `onReconnect`. `stop()` ends the connection and never reconnects.
 *
 * @see docs/architecture/adr/ADR-0014-realtime-updates.md
 */
export function createPgListener(opts: PgListenerOptions): { start(): Promise<void>; stop(): Promise<void> } {
  for (const channel of opts.channels) {
    if (!CHANNEL_NAME.test(channel)) throw new Error(`Invalid channel name "${channel}".`);
  }
  const backoff = opts.backoffMs ?? DEFAULT_BACKOFF;
  let client: pg.Client | undefined;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  // A function, so the compiler does not assume the flag stays the same across an await.
  const isStopped = (): boolean => stopped;
  let delay = backoff.initial;

  async function connect(): Promise<void> {
    const next = new pg.Client({
      connectionString: opts.url,
      keepAlive: true,
      ...(opts.applicationName === undefined ? {} : { application_name: opts.applicationName }),
    });
    // An error on an idle connection must never crash the process; the 'end' event reconnects.
    next.on('error', (err: Error) => {
      opts.logger.warn({ err: err.message }, 'pg listener connection error');
    });
    next.on('notification', (message) => {
      try {
        opts.onNotification(message.channel, message.payload ?? '');
      } catch (err) {
        opts.logger.error({ err }, 'pg listener handler threw');
      }
    });
    next.on('end', () => {
      if (client === next) client = undefined;
      if (!stopped) opts.logger.warn({ channels: opts.channels }, 'pg listener disconnected');
      schedule();
    });
    try {
      await next.connect();
      for (const channel of opts.channels) await next.query(`LISTEN ${pg.escapeIdentifier(channel)}`);
    } catch (err) {
      next.removeAllListeners('end');
      await next.end().catch(() => undefined);
      throw err;
    }
    if (isStopped()) {
      next.removeAllListeners('end');
      await next.end().catch(() => undefined);
      return;
    }
    client = next;
  }

  function schedule(): void {
    if (stopped || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      void reconnect();
    }, delay);
    delay = Math.min(backoff.max, delay * 2);
  }

  async function reconnect(): Promise<void> {
    if (stopped) return;
    try {
      await connect();
    } catch {
      opts.logger.warn({ channels: opts.channels }, 'pg listener reconnect failed');
      schedule();
      return;
    }
    if (isStopped()) return;
    delay = backoff.initial;
    opts.logger.info({ channels: opts.channels }, 'pg listener reconnected');
    opts.onReconnect?.();
  }

  return {
    async start() {
      stopped = false;
      await connect();
      delay = backoff.initial;
    },
    async stop() {
      stopped = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      const current = client;
      client = undefined;
      if (current !== undefined) {
        current.removeAllListeners('end');
        await current.end().catch(() => undefined);
      }
    },
  };
}
