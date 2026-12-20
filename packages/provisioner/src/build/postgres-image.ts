import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { BuildError } from './types.js';

/**
 * Writes the Dockerfile (and seed.sql when there is seed data) for a Postgres image (BUILD_MODEL section 1).
 * The base must be a digest-pinned image reference: no spaces or newlines can reach the Dockerfile.
 *
 * Files are 0600 inside a 0700 directory. seed.sql is capped at 64 KiB (ENV_SPEC).
 *
 * @see docs/specs/BUILD_MODEL.md#1-what-is-built
 */

/** A Postgres base image reference pinned by digest. */
export const PINNED_BASE = /^[a-z0-9][a-z0-9./_-]*(?::[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}$/;
export const SEED_MAX_BYTES = 64 * 1024;

/** The Dockerfile text for a Postgres image. The seed line appears only when there is seed SQL. */
export function postgresDockerfile(base: string, seedSql: string | null): string {
  const lines = [`FROM ${base}`];
  if (seedSql !== null) lines.push('COPY --chmod=0644 seed.sql /docker-entrypoint-initdb.d/001-seed.sql');
  return `${lines.join('\n')}\n`;
}

export async function generatePostgresContext(
  dir: string,
  base: string,
  seedSql: string | null,
): Promise<void> {
  if (!PINNED_BASE.test(base))
    throw new BuildError('BUILD_FAILED', 'postgres base image must be pinned by sha256 digest');
  if (seedSql !== null && Buffer.byteLength(seedSql, 'utf8') > SEED_MAX_BYTES) {
    throw new BuildError('BUILD_FAILED', 'seed SQL is larger than 64 KiB');
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);

  await writeFile(path.join(dir, 'Dockerfile'), postgresDockerfile(base, seedSql), { mode: 0o600 });
  await chmod(path.join(dir, 'Dockerfile'), 0o600);
  if (seedSql !== null) {
    await writeFile(path.join(dir, 'seed.sql'), seedSql, { mode: 0o600 });
    await chmod(path.join(dir, 'seed.sql'), 0o600);
  }
}
