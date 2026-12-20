import { afterAll, describe, expect, it } from 'vitest';
import { dockerRun, NODE_BASE } from '@cloudforge/test-utils';
import { dockerEnvOrSkip, setupLocal } from './harness.js';
import type { Local } from './harness.js';

/**
 * An apply that fails midway, then a destroy. A container without CloudForge labels takes the API container's name
 * before the apply, so the apply creates the network and the database and then fails at the API container
 * (TF_APPLY_FAILED with partial resources). The destroy removes what exists, the observed resources are empty, and
 * the squatter (which is not CloudForge's) is removed by the test afterwards.
 */

const docker = await dockerEnvOrSkip();
const L: Local | null = docker === null ? null : await setupLocal('dk-partial', docker);
const host = docker?.dockerHost ?? null;
const squatters: string[] = [];

afterAll(async () => {
  if (squatters.length > 0) await dockerRun(host, ['rm', '-f', ...squatters]);
  await L?.close();
});

describe.skipIf(L === null)('destroy after a partial apply (real Docker and Terraform)', () => {
  it('T-NET-01 destroys the objects a failed apply left behind and observes nothing afterwards', async () => {
    const local = L as Local;
    const p = await local.planned();

    // The API container name comes from the execution plan the target would run.
    const exec = await local.db.executionPlan.findFirstOrThrow({ where: { planId: p.planId } });
    const summary = exec.changeSummary as {
      changes: { type: string; labels: Record<string, string>; keyAttributes: { name?: string } }[];
    };
    const apiName = summary.changes.find(
      (c) => c.type === 'docker_container' && c.labels['cloudforge.component'] === 'api',
    )?.keyAttributes.name;
    expect(apiName).toBeDefined();
    const squatter = await dockerRun(host, ['create', '--name', apiName ?? '', NODE_BASE, 'sleep', '600']);
    squatters.push(squatter.trim());

    const applyOp = await local.approve(p);
    const failed = await local.runUntil(applyOp.id, ['succeeded', 'failed', 'outcome_unknown']);
    expect(failed.status).toBe('failed');
    expect(failed.failureCode).toBe('TF_APPLY_FAILED');
    const partial = await dockerRun(host, ['ps', '-a', '-q', '--filter', `label=cloudforge.env=${p.envId}`]);
    expect(
      partial
        .trim()
        .split('\n')
        .filter((l) => l !== '').length,
    ).toBeGreaterThan(0);

    expect((await local.destroy(p.envId)).status).toBe('succeeded');
    const left = await dockerRun(host, ['ps', '-a', '-q', '--filter', `label=cloudforge.env=${p.envId}`]);
    const nets = await dockerRun(host, [
      'network',
      'ls',
      '-q',
      '--filter',
      `label=cloudforge.env=${p.envId}`,
    ]);
    expect(left.trim()).toBe('');
    expect(nets.trim()).toBe('');
  });
});
