import { randomBytes } from 'node:crypto';
import { createPrismaClient, disconnect } from '@cloudforge/db';
import type { DbClient } from '@cloudforge/db';
import { Client } from 'pg';

/** The migrated database that every test database is cloned from. */
export const TEMPLATE_DB = 'cloudforge_test_template';

// The only databases this module will ever create or drop. Never `cloudforge` or `postgres`.
const TEST_DB_NAME = /^cloudforge_test_[0-9a-f]{8}$/;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const STAMP_PREFIX = 'cf-test-created-at:';
// Public dev credentials from infra/local/compose.yaml (also in .env.example).
const DEFAULT_ADMIN_URL = 'postgresql://cloudforge:cloudforge@localhost:5432/postgres';

export type TestDatabase = { url: string; name: string; db: DbClient; drop(): Promise<void> };

/**
 * Reads one of the two test-only variables. The type limits the names at compile time, and the
 * lint rule stays on everywhere else in this package.
 *
 * @see docs/specs/CONFIGURATION.md#3-test-configuration
 */
function readTestEnv(name: 'DATABASE_URL' | 'TEST_DATABASE_ADMIN_URL'): string | undefined {
  // eslint-disable-next-line no-restricted-properties -- CF-013: test-utils may read only these two variables (CONFIGURATION section 3)
  const value = process.env[name];
  return value === undefined || value === '' ? undefined : value;
}

/**
 * The connection used to create and drop test databases: `TEST_DATABASE_ADMIN_URL`, else
 * `DATABASE_URL` with database `postgres`, else the public dev default.
 */
export function resolveAdminUrl(): string {
  const explicit = readTestEnv('TEST_DATABASE_ADMIN_URL');
  if (explicit !== undefined) return explicit;
  const dev = readTestEnv('DATABASE_URL');
  if (dev !== undefined) return withDatabase(dev, 'postgres');
  return DEFAULT_ADMIN_URL;
}

/** Same server and credentials, different database name. */
export function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

/** Throws unless the server is on this machine. Runs before any CREATE or DROP DATABASE. */
export function assertLocalHost(adminUrl: string): void {
  let hostname: string;
  try {
    hostname = new URL(adminUrl).hostname;
  } catch {
    throw new Error('Refusing to manage test databases: the admin database URL is not a valid URL');
  }
  if (!LOCAL_HOSTS.has(hostname)) {
    throw new Error(
      `Refusing to manage test databases on host "${hostname}": only localhost, 127.0.0.1 and ::1 are allowed`,
    );
  }
}

/** Throws unless `name` is the template or a generated test database name. */
export function assertManagedDatabaseName(name: string): void {
  if (name !== TEMPLATE_DB && !TEST_DB_NAME.test(name)) {
    throw new Error(
      `Refusing to create or drop database ${JSON.stringify(name)}: only ${TEMPLATE_DB} and cloudforge_test_<8 hex> are allowed`,
    );
  }
}

async function withAdmin<T>(adminUrl: string, run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: adminUrl });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

/**
 * Creates a managed database, optionally cloned from the template, and stamps it with its creation
 * time (Postgres does not record one).
 */
export async function createDatabase(
  name: string,
  opts: { template?: string; adminUrl?: string; createdAtMs?: number } = {},
): Promise<void> {
  const adminUrl = opts.adminUrl ?? resolveAdminUrl();
  assertManagedDatabaseName(name);
  if (opts.template !== undefined) assertManagedDatabaseName(opts.template);
  assertLocalHost(adminUrl);
  const createdAtMs = opts.createdAtMs ?? Date.now();
  if (!Number.isSafeInteger(createdAtMs)) throw new Error('createdAtMs must be an integer');
  const template = opts.template === undefined ? '' : ` TEMPLATE "${opts.template}"`;
  await withAdmin(adminUrl, async (client) => {
    await client.query(`CREATE DATABASE "${name}"${template}`);
    await client.query(`COMMENT ON DATABASE "${name}" IS '${STAMP_PREFIX}${String(createdAtMs)}'`);
  });
}

/** Drops a managed database and disconnects anyone still connected to it. */
export async function dropDatabase(name: string, adminUrl: string = resolveAdminUrl()): Promise<void> {
  assertManagedDatabaseName(name);
  assertLocalHost(adminUrl);
  await withAdmin(adminUrl, async (client) => {
    await client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  });
}

/**
 * Drops test databases left behind by crashed runs: generated names with no open connection that
 * were created before `cutoffMs` (or carry no creation stamp). The template is never dropped here.
 * Returns the dropped names.
 */
export async function dropLeftoverTestDatabases(
  cutoffMs: number,
  adminUrl: string = resolveAdminUrl(),
): Promise<string[]> {
  assertLocalHost(adminUrl);
  const rows = await withAdmin(adminUrl, async (client) => {
    const result = await client.query<{ datname: string; comment: string | null; connections: number }>(
      `SELECT d.datname,
              shobj_description(d.oid, 'pg_database') AS comment,
              (SELECT count(*)::int FROM pg_stat_activity a WHERE a.datname = d.datname) AS connections
         FROM pg_database d
        WHERE d.datname LIKE 'cloudforge\\_test\\_%'`,
    );
    return result.rows;
  });
  const dropped: string[] = [];
  for (const row of rows) {
    if (!TEST_DB_NAME.test(row.datname) || row.connections > 0) continue;
    const stamp =
      row.comment?.startsWith(STAMP_PREFIX) === true ? Number(row.comment.slice(STAMP_PREFIX.length)) : NaN;
    if (Number.isFinite(stamp) && stamp >= cutoffMs) continue;
    await dropDatabase(row.datname, adminUrl);
    dropped.push(row.datname);
  }
  return dropped;
}

/**
 * Creates an isolated database cloned from the migrated template. Call `drop()` in `afterAll`.
 *
 * @see docs/specs/DATA_MODEL.md#9-migrations-seeds-and-test-isolation
 */
export async function createTestDatabase(): Promise<TestDatabase> {
  const adminUrl = resolveAdminUrl();
  const name = `cloudforge_test_${randomBytes(4).toString('hex')}`;
  await createDatabase(name, { template: TEMPLATE_DB, adminUrl });
  const url = withDatabase(adminUrl, name);
  const db = createPrismaClient({ url, poolSize: 2 });
  let dropped = false;
  return {
    url,
    name,
    db,
    async drop() {
      if (dropped) return;
      dropped = true;
      await disconnect(db);
      await dropDatabase(name, adminUrl);
    },
  };
}
