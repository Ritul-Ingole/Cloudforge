import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createLogger } from '@cloudforge/core';
import { createLocalDockerBuildExecutor, generatePostgresContext, imageLabels } from '../../src/index.js';
import { ENV, ORG, COMMIT, makeLoggedCtx } from './helpers.js';

/**
 * Real Docker. This file runs only in the `docker` Vitest project (CF-066 runs it). It builds two images that
 * are small and safe: a scratch image from a snapshot, and the Postgres image from the pinned base. Both are
 * removed by exact image ID afterwards. The pinned base is left in the local image cache, as the pull left it.
 */

const dockerReady = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;
const PATH = '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin';
const PG_BASE_PINNED =
  'postgres:17-alpine@sha256:cc4e2396139bef278ab10859a6c70354cdf388d845381a01ca0aadce12f104c0';

const created: string[] = [];
afterAll(() => {
  // Remove only the images this file built, by exact ID.
  for (const id of created) spawnSync('docker', ['rmi', id], { stdio: 'ignore' });
});

describe.skipIf(!dockerReady)('T-BLD-02 real docker builds', () => {
  it('T-BLD-02 builds a scratch image with the ownership labels and reports it with exists()', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'cf-docker-real-'));
    const snapshotDir = path.join(root, 'snap');
    mkdirSync(snapshotDir);
    writeFileSync(path.join(snapshotDir, 'Dockerfile'), 'FROM scratch\nCOPY hello.txt /hello.txt\n');
    writeFileSync(path.join(snapshotDir, 'hello.txt'), 'hello\n');
    const buildKey = 'e'.repeat(64);
    const labels = imageLabels({
      organizationId: ORG,
      environmentId: ENV,
      component: 'api',
      buildKey,
      commitSha: COMMIT,
    });

    const executor = createLocalDockerBuildExecutor({
      dataDir: root,
      logger: createLogger({ service: 'script', level: 'silent' }),
      postgresBaseImage: PG_BASE_PINNED,
      home: homedir(),
      path: PATH,
    });
    const { ctx } = makeLoggedCtx(root);
    const result = await executor.build(
      {
        kind: 'container',
        buildKey,
        component: 'api',
        snapshotDir,
        contextDir: snapshotDir,
        dockerfile: 'Dockerfile',
        labels,
        timeoutSeconds: 300,
        repositoryTrusted: true,
      },
      ctx,
    );
    created.push(result.ref);
    expect(result.ref).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(
      await executor.exists({
        component: 'api',
        kind: 'container',
        buildKey,
        ref: result.ref,
        digest: result.ref,
      }),
    ).toBe(true);

    const inspect = spawnSync(
      'docker',
      ['image', 'inspect', '--format', '{{json .Config.Labels}}', result.ref],
      { encoding: 'utf8' },
    );
    expect(JSON.parse(inspect.stdout.trim()) as Record<string, string>).toMatchObject({
      'cloudforge.managed': 'true',
      'cloudforge.build-key': buildKey,
    });
  });

  it('T-BLD-02 builds the Postgres image from the pinned base and an optional seed', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'cf-docker-pg-'));
    const dir = path.join(root, 'pg');
    await generatePostgresContext(dir, PG_BASE_PINNED, 'SELECT 1;');
    const executor = createLocalDockerBuildExecutor({
      dataDir: root,
      logger: createLogger({ service: 'script', level: 'silent' }),
      postgresBaseImage: PG_BASE_PINNED,
      home: homedir(),
      path: PATH,
    });
    const { ctx } = makeLoggedCtx(root);
    const buildKey = 'f'.repeat(64);
    const result = await executor.build(
      {
        kind: 'postgres',
        buildKey,
        component: 'db',
        contextDir: dir,
        dockerfile: 'Dockerfile',
        labels: imageLabels({
          organizationId: ORG,
          environmentId: ENV,
          component: 'db',
          buildKey,
          commitSha: COMMIT,
        }),
        timeoutSeconds: 600,
      },
      ctx,
    );
    created.push(result.ref);
    expect(result.digest).toBe(result.ref);
  });
});
