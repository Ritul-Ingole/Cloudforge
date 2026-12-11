import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import {
  TEMPLATE_DB,
  assertLocalHost,
  createDatabase,
  dropDatabase,
  dropLeftoverTestDatabases,
  resolveAdminUrl,
  withDatabase,
} from './db.js';

const MIGRATE_TIMEOUT_MS = 120_000;
const OUTPUT_CAP_BYTES = 64 * 1024;

const dbPackageDir = path.resolve(import.meta.dirname, '../../db');

/**
 * Applies the committed migrations to `databaseUrl` with `prisma migrate deploy`. Runs the CLI with
 * node and an argv array (no shell), a minimal environment, a timeout and a capped output buffer.
 */
async function migrate(databaseUrl: string): Promise<void> {
  const cli = createRequire(path.join(dbPackageDir, 'package.json')).resolve('prisma/build/index.js');
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'migrate', 'deploy'], {
      cwd: dbPackageDir,
      shell: false,
      timeout: MIGRATE_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        DATABASE_URL: databaseUrl,
        PRISMA_HIDE_UPDATE_MESSAGE: '1',
        CHECKPOINT_DISABLE: '1',
        NO_COLOR: '1',
      },
    });
    let output = '';
    const keep = (chunk: Buffer): void => {
      output = (output + chunk.toString('utf8')).slice(-OUTPUT_CAP_BYTES);
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      const reason = signal === null ? `exit code ${String(code)}` : `signal ${signal}`;
      reject(
        new Error(
          `Migrating ${TEMPLATE_DB} failed (${reason}):\n${output.split(databaseUrl).join('<database url>')}`,
        ),
      );
    });
  });
}

/**
 * Vitest global setup for the integration project: removes leftovers from crashed runs, then
 * recreates and migrates the template database once per run.
 *
 * @see docs/quality/TEST_STRATEGY.md#2-isolation-and-reset
 */
export default async function setup(): Promise<void> {
  const runStartedAtMs = Date.now();
  const adminUrl = resolveAdminUrl();
  assertLocalHost(adminUrl);
  await dropLeftoverTestDatabases(runStartedAtMs, adminUrl);
  await dropDatabase(TEMPLATE_DB, adminUrl);
  await createDatabase(TEMPLATE_DB, { adminUrl, createdAtMs: runStartedAtMs });
  await migrate(withDatabase(adminUrl, TEMPLATE_DB));
}
