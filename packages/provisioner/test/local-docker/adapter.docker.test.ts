import { afterAll, describe, expect, it } from 'vitest';
import { createLogger, newId } from '@cloudforge/core';
import { createLocalDockerAdapter } from '../../src/index.js';
import type { LocalDockerSettings } from '../../src/index.js';
import { makeCtx, tempDataDir } from '../helpers.js';
import { TARGET } from './helpers.js';
import { rmSync } from 'node:fs';
import { existsSync } from 'node:fs';
import path from 'node:path';

/**
 * Runs against the real Docker daemon and the real Terraform binary named by TERRAFORM_BIN. It is not part of the
 * gates (`*.docker.test.ts` is excluded from `pnpm test:unit`). Run it by hand:
 *   pnpm exec vitest run --root ../.. --project docker packages/provisioner/test/local-docker
 *
 * Every object it creates carries a fresh environment label, and it removes them by that label.
 */

const REPO = path.resolve(import.meta.dirname, '../../../..');
// The provisioner package may not depend on @cloudforge/test-utils, so this file reads its own variables. It runs when
// CF_TEST_DOCKER=1 (pnpm test:docker, where a missing tool must fail), or when Terraform is configured or pinned.
/* eslint-disable no-restricted-properties -- opt-in real-Docker run reads its own variables */
const PINNED = path.resolve(import.meta.dirname, '../../../../.cloudforge/tools/terraform/1.16.7/terraform');
const strict = process.env.CF_TEST_DOCKER === '1';
const TERRAFORM_BIN = process.env.TERRAFORM_BIN ?? (existsSync(PINNED) ? PINNED : '');
const enabled = strict || TERRAFORM_BIN !== '';
/* eslint-enable no-restricted-properties */

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function settings(dataDir: string): LocalDockerSettings {
  return {
    enabled: true,
    terraformBin: TERRAFORM_BIN,
    // eslint-disable-next-line no-restricted-properties -- opt-in real-Docker run reads its own variables
    dockerHost: process.env.DOCKER_HOST ?? null,
    // eslint-disable-next-line no-restricted-properties -- opt-in real-Docker run reads its own variables
    home: process.env.HOME ?? dataDir,
    path: '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin',
    dataDir,
    modulesDir: path.join(REPO, 'infra/modules/local-docker'),
    providerLockFile: path.join(REPO, 'infra/provider-locks/local-docker/.terraform.lock.hcl'),
    postgresBaseImage: `postgres:17-alpine@sha256:${'d'.repeat(64)}`,
    logger: createLogger({ service: 'worker', level: 'error', version: '0.0.0', env: 'development' }),
  };
}

describe.skipIf(!enabled)('local_docker adapter against real Docker', () => {
  it('T-LIFE-12 reports the target available and finds nothing to remove for a new environment', async () => {
    const dataDir = tempDataDir();
    dirs.push(dataDir);
    const adapter = createLocalDockerAdapter(settings(dataDir));
    const availability = await adapter.checkAvailability(TARGET);
    expect(availability).toEqual({ status: 'available', reason: null });

    const env = newId();
    const { ctx } = makeCtx(dataDir, { environmentId: env });
    const observed = await adapter.observe(
      { target: TARGET, mode: 'environment', environmentId: env, expected: [] },
      ctx,
    );
    expect(observed).toEqual({ resources: [], endpoints: [] });
    const removed = await adapter.removeLeftovers?.({ organizationId: newId(), environmentId: env }, ctx);
    expect(removed).toEqual({ removed: 0 });
  });

  it('T-LIFE-12 plans a destroy as empty for an environment with no state', async () => {
    const dataDir = tempDataDir();
    dirs.push(dataDir);
    const adapter = createLocalDockerAdapter(settings(dataDir));
    const { ctx } = makeCtx(dataDir, { environmentId: newId() });
    const planned = await adapter.planDestroy(
      { target: TARGET, environmentId: ctx.environmentId, lastAppliedCandidate: null },
      ctx,
    );
    expect(planned.empty).toBe(true);
  });
});
