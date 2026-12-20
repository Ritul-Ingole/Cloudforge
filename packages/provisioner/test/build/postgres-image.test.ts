import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BuildError, SEED_MAX_BYTES, generatePostgresContext, postgresDockerfile } from '../../src/index.js';
import { PG_BASE } from './helpers.js';

const newDir = () => path.join(mkdtempSync(path.join(tmpdir(), 'cf-pg-')), 'ctx');

describe('T-BLD-02 Postgres build context', () => {
  it('T-BLD-02 writes a Dockerfile from the pinned base, with no COPY line when there is no seed', async () => {
    const dir = newDir();
    await generatePostgresContext(dir, PG_BASE, null);
    expect(readFileSync(path.join(dir, 'Dockerfile'), 'utf8')).toBe(`FROM ${PG_BASE}\n`);
  });

  it('T-BLD-02 copies the seed to the init directory when seed SQL is given', async () => {
    const dir = newDir();
    await generatePostgresContext(dir, PG_BASE, 'CREATE TABLE notes (id int);\n');
    expect(readFileSync(path.join(dir, 'Dockerfile'), 'utf8')).toBe(
      `FROM ${PG_BASE}\nCOPY --chmod=0644 seed.sql /docker-entrypoint-initdb.d/001-seed.sql\n`,
    );
    expect(readFileSync(path.join(dir, 'seed.sql'), 'utf8')).toBe('CREATE TABLE notes (id int);\n');
  });

  it('T-BLD-02 rejects a base that is not pinned by digest, or that could add Dockerfile lines', async () => {
    const bad = [
      'postgres:17-alpine',
      'postgres:17',
      `postgres:17\nRUN curl evil`,
      `postgres:17 ${'@sha256:' + 'd'.repeat(64)}`,
      `postgres@sha256:${'D'.repeat(64)}`,
    ];
    for (const base of bad) {
      await expect(
        generatePostgresContext(newDir(), base, null),
        JSON.stringify(base),
      ).rejects.toBeInstanceOf(BuildError);
    }
  });

  it('T-BLD-02 accepts exactly 64 KiB of seed SQL and rejects one byte more', async () => {
    await expect(
      generatePostgresContext(newDir(), PG_BASE, 'a'.repeat(SEED_MAX_BYTES)),
    ).resolves.toBeUndefined();
    await expect(
      generatePostgresContext(newDir(), PG_BASE, 'a'.repeat(SEED_MAX_BYTES + 1)),
    ).rejects.toMatchObject({
      code: 'BUILD_FAILED',
    });
  });

  it('T-BLD-02 writes the files 0600 inside a 0700 directory', async () => {
    const dir = newDir();
    await generatePostgresContext(dir, PG_BASE, 'SELECT 1;');
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    for (const file of ['Dockerfile', 'seed.sql']) {
      expect(statSync(path.join(dir, file)).mode & 0o777, file).toBe(0o600);
    }
  });
});

describe('postgresDockerfile (BUILD_MODEL section 2 digest input)', () => {
  it('T-BLD-03 gives different text, so a different build key, when the base or the seed line changes', () => {
    const other = `postgres:17-alpine@sha256:${'e'.repeat(64)}`;
    expect(postgresDockerfile(PG_BASE, null)).not.toBe(postgresDockerfile(other, null));
    expect(postgresDockerfile(PG_BASE, null)).not.toBe(postgresDockerfile(PG_BASE, 'SELECT 1;'));
    expect(postgresDockerfile(PG_BASE, 'SELECT 1;')).toContain('COPY --chmod=0644 seed.sql');
  });
});
