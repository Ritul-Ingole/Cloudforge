import type { Logger } from '@cloudforge/core';
import pg from 'pg';

/** Advisory lock ids (QUEUE_AND_WORKER sections 10 and 11). One place, so two roles never share an id. */
export const ADVISORY_LOCK_IDS = { scheduler: 727001, dispatcher: 727002 } as const;

export type AdvisoryLock = {
  /** Resolves when the connection that holds the lock is gone; the lock is released with it. */
  lost: Promise<void>;
  /** Unlocks and ends the connection. Safe to call after the lock was lost. */
  release(): Promise<void>;
};

/**
 * Tries to take a session-level advisory lock on a dedicated connection. Returns null when another
 * session holds it; throws when the connection cannot be made. The lock lives as long as the
 * connection, so a crashed holder frees it. Logs never contain the connection URL.
 */
export async function tryAcquireAdvisoryLock(opts: {
  url: string;
  id: number;
  logger: Logger;
  applicationName?: string;
}): Promise<AdvisoryLock | null> {
  const client = new pg.Client({
    connectionString: opts.url,
    keepAlive: true,
    ...(opts.applicationName === undefined ? {} : { application_name: opts.applicationName }),
  });
  let markLost: () => void = () => undefined;
  const lost = new Promise<void>((resolve) => {
    markLost = resolve;
  });
  // An error on an idle connection must never crash the process; the connection ends and the lock is gone.
  client.on('error', (err: Error) => {
    opts.logger.warn({ lockId: opts.id, err: err.message }, 'advisory lock connection error');
    markLost();
  });
  client.on('end', markLost);
  try {
    await client.connect();
    const result = await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [opts.id]);
    if (result.rows[0]?.ok !== true) {
      client.removeAllListeners('end');
      await client.end();
      return null;
    }
  } catch (err) {
    await client.end().catch(() => undefined);
    throw err;
  }
  return {
    lost,
    async release() {
      await client.query('SELECT pg_advisory_unlock($1)', [opts.id]).catch(() => undefined);
      await client.end().catch(() => undefined);
    },
  };
}
