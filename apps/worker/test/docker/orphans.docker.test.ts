import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { createLogger } from '@cloudforge/core';
import { dockerRun, NODE_BASE } from '@cloudforge/test-utils';
import { LOCAL_ORPHAN_GRACE_MS, scanLocalDocker } from '../../src/scheduler/jobs/orphan-scan.js';
import { dockerEnvOrSkip, setupLocal } from './harness.js';
import type { Local } from './harness.js';

/**
 * A labelled container whose environment does not exist, on the real daemon. The orphan scan (TERRAFORM_EXECUTION
 * section 9) counts it on the first sighting, and removes it on a second sighting at least ten minutes later.
 */

const docker = await dockerEnvOrSkip();
const L: Local | null = docker === null ? null : await setupLocal('dk-orphan', docker);
const host = docker?.dockerHost ?? null;
const created: string[] = [];

afterAll(async () => {
  if (created.length > 0) await dockerRun(host, ['rm', '-f', ...created]);
  await L?.close();
});

describe.skipIf(L === null)('orphan scan on the real daemon', () => {
  it('T-NET-01 removes a labelled orphan of this database on its second sighting', async () => {
    const local = L as Local;
    const orphanEnv = randomUUID();
    const id = (
      await dockerRun(host, [
        'create',
        '--label',
        'cloudforge.managed=true',
        '--label',
        `cloudforge.org=${local.t.org.id}`,
        '--label',
        `cloudforge.env=${orphanEnv}`,
        '--label',
        'cloudforge.component=web',
        NODE_BASE,
        'sleep',
        '600',
      ])
    ).trim();
    created.push(id);
    await dockerRun(host, ['start', id]);

    const signal = new AbortController().signal;
    const logger = createLogger({ service: 'worker', level: 'error', version: '0.0.0', env: 'development' });
    const first = await scanLocalDocker(local.deps, signal, logger);
    expect(first.left).toBeGreaterThanOrEqual(1);
    expect(
      (
        await dockerRun(host, [
          'ps',
          '-a',
          '-q',
          '--no-trunc',
          '--filter',
          `label=cloudforge.env=${orphanEnv}`,
        ])
      ).trim(),
    ).toBe(id);

    // The second sighting is ten minutes later on the injected clock: no internal map is edited.
    local.clock.set(new Date(local.clock.now().getTime() + LOCAL_ORPHAN_GRACE_MS + 1));
    const second = await scanLocalDocker(local.deps, signal, logger);
    expect(second.removed, JSON.stringify({ first, second })).toBeGreaterThanOrEqual(1);
    expect(
      (
        await dockerRun(host, [
          'ps',
          '-a',
          '-q',
          '--no-trunc',
          '--filter',
          `label=cloudforge.env=${orphanEnv}`,
        ])
      ).trim(),
    ).toBe('');
  });
});
