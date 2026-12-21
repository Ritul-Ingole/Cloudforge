import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { dockerRun, NODE_BASE } from '@cloudforge/test-utils';
import { dockerEnvOrSkip, setupLocal } from './harness.js';
import type { Local } from './harness.js';

/**
 * Destroy removes a labelled container that Terraform never recorded (FR-ENV-03). A crash during apply can leave
 * such a container on the environment network; the Terraform destroy alone cannot remove that network. The test
 * starts one container outside Terraform, with this environment's three labels and on its network, then deletes the
 * environment. Two look-alikes must survive: one of another environment of the same organization, one of another
 * organization with the same environment id. Their ids are made up and exist in no database.
 *
 * The image comes from the local cache (`--pull never`). Every container the test creates is removed by exact id.
 * Run by `pnpm test:docker` only (CF_TEST_DOCKER=1).
 */

const docker = await dockerEnvOrSkip();
const L: Local | null = docker === null ? null : await setupLocal('dk-untracked', docker);
const host = docker?.dockerHost ?? null;
const created: string[] = [];

afterAll(async () => {
  if (created.length > 0) await dockerRun(host, ['rm', '-f', '-v', ...created]);
  await L?.close();
});

const lines = (text: string): string[] => text.split('\n').filter((l) => l.trim() !== '');

/** Starts `sleep` in a cached image with the given labels, optionally on a network. Returns the full container id. */
async function startLabelled(labels: Record<string, string>, network: string | null): Promise<string> {
  const flags = Object.entries(labels).flatMap(([k, v]) => ['--label', `${k}=${v}`]);
  const net = network === null ? [] : ['--network', network];
  const id = (
    await dockerRun(host, ['create', '--pull', 'never', ...flags, ...net, NODE_BASE, 'sleep', '600'])
  ).trim();
  created.push(id);
  await dockerRun(host, ['start', id]);
  return id;
}

/** Ids of the containers matching every filter (Docker combines them with AND), running or not. */
async function idsWhere(...filters: string[]): Promise<string[]> {
  const flags = filters.flatMap((f) => ['--filter', f]);
  return lines(await dockerRun(host, ['ps', '-a', '-q', '--no-trunc', ...flags]));
}

describe.skipIf(L === null)(
  'destroy of an environment with an untracked container (real Docker and Terraform)',
  () => {
    it('T-NET-01 removes the labelled container Terraform does not record and leaves other environments and organizations alone', async () => {
      const local = L as Local;
      const p = await local.planned();
      const applyOp = await local.approve(p);
      const applied = await local.runUntil(applyOp.id, ['succeeded', 'failed', 'outcome_unknown']);
      expect(applied.status).toBe('succeeded');

      const orgId = local.t.org.id;
      const net = lines(
        await dockerRun(host, [
          'network',
          'ls',
          '--format',
          '{{.Name}}',
          '--filter',
          `label=cloudforge.env=${p.envId}`,
        ]),
      );
      expect(net.length).toBe(1);

      const labels = (org: string, env: string): Record<string, string> => ({
        'cloudforge.managed': 'true',
        'cloudforge.org': org,
        'cloudforge.env': env,
        'cloudforge.component': 'extra',
      });
      const untracked = await startLabelled(labels(orgId, p.envId), net[0] ?? null);
      const otherEnv = await startLabelled(labels(orgId, randomUUID()), null);
      const otherOrg = await startLabelled(labels(randomUUID(), p.envId), null);
      expect(await idsWhere(`label=cloudforge.env=${p.envId}`, `label=cloudforge.org=${orgId}`)).toContain(
        untracked,
      );

      const del = await local.t.developer.agent.call(
        'delete',
        local.r.orgPath(`/environments/${p.envId}`),
        {},
      );
      expect(del.status).toBe(202);
      const destroyId = (del.body as { operation: { id: string } }).operation.id;
      const destroyed = await local.runUntil(destroyId, ['succeeded', 'failed']);
      expect(destroyed.status).toBe('succeeded');

      // The untracked container is gone, and so is everything else labelled with the environment.
      expect(await idsWhere(`id=${untracked}`)).toEqual([]);
      expect(await idsWhere(`label=cloudforge.env=${p.envId}`, `label=cloudforge.org=${orgId}`)).toEqual([]);
      expect(
        lines(
          await dockerRun(host, [
            'network',
            'ls',
            '-q',
            '--no-trunc',
            '--filter',
            `label=cloudforge.env=${p.envId}`,
          ]),
        ),
      ).toEqual([]);

      // The look-alikes were not touched and are still running.
      expect(await idsWhere(`id=${otherEnv}`)).toEqual([otherEnv]);
      expect(await idsWhere(`id=${otherOrg}`)).toEqual([otherOrg]);
      const running = lines(await dockerRun(host, ['ps', '-q', '--no-trunc', '--filter', `id=${otherEnv}`]));
      expect(running).toEqual([otherEnv]);
    });
  },
);
