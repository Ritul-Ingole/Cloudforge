import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/prisma/client.js';
import type { DbClient } from './types.js';

/**
 * Creates a Prisma client backed by the `pg` driver adapter. The connection URL is passed in by
 * the caller (apps read it through `loadConfig()`); this package never reads the environment.
 * No connection is opened until the first query.
 *
 * @see docs/specs/DATA_MODEL.md#9-migrations-seeds-and-test-isolation
 */
export function createPrismaClient(opts: { url: string; poolSize: number; logQueries?: boolean }): DbClient {
  const adapter = new PrismaPg({ connectionString: opts.url, max: opts.poolSize });
  return new PrismaClient({
    adapter,
    ...(opts.logQueries === true ? { log: ['query' as const] } : {}),
  });
}

/** Closes the client and its connection pool. */
export async function disconnect(client: DbClient): Promise<void> {
  await client.$disconnect();
}
