import { afterAll, describe, expect, it } from 'vitest';
import { dockerRun } from '@cloudforge/test-utils';
import { dockerEnvOrSkip, setupLocal } from './harness.js';
import type { Local } from './harness.js';

/**
 * The full lifecycle of a local environment against real Docker and Terraform: prepare, approve, apply, health,
 * endpoint, destroy. Run by `pnpm test:docker` only (CF_TEST_DOCKER=1); the unit and integration gates skip it.
 *
 * Endpoint note: the demo spec publishes the API, so its check is `GET /healthz` on the host port (JSON), not the
 * demo HTML page of the notes-local fixture, which needs a web component the demo repository does not have.
 */

const docker = await dockerEnvOrSkip();
const L: Local | null = docker === null ? null : await setupLocal('dk-life', docker);

afterAll(async () => {
  await L?.close();
});

type Inspected = {
  Name: string;
  Config: { Labels: Record<string, string> };
  NetworkSettings: {
    Ports: Record<string, { HostIp: string; HostPort: string }[] | null>;
    Networks: Record<string, unknown>;
  };
};

const lines = (text: string): string[] => text.split('\n').filter((l) => l.trim() !== '');

/** Containers and networks labelled with the environment, inspected from the daemon. */
async function inspectEnv(envId: string) {
  const host = docker?.dockerHost ?? null;
  const filter = `label=cloudforge.env=${envId}`;
  const ids = lines(await dockerRun(host, ['ps', '-a', '-q', '--no-trunc', '--filter', filter]));
  const networks = lines(
    await dockerRun(host, ['network', 'ls', '--format', '{{.Name}}', '--filter', filter]),
  );
  const containers =
    ids.length === 0
      ? []
      : (JSON.parse(await dockerRun(host, ['inspect', '--type', 'container', ...ids])) as Inspected[]);
  return { containers, networks };
}

describe.skipIf(L === null)('local_docker lifecycle (real Docker and Terraform)', () => {
  it('T-NET-01 runs prepare, approval, apply and health, then destroys every labelled object', async () => {
    const local = L as Local;
    const p = await local.planned();
    const applyOp = await local.approve(p);
    const done = await local.runUntil(applyOp.id, ['succeeded', 'failed', 'outcome_unknown']);
    expect(done.status).toBe('succeeded');
    expect((await local.envOf(p.envId)).status).toBe('ready');

    const result = done.result as { endpoints: { component: string; url: string }[] };
    const api = result.endpoints.find((e) => e.component === 'api');
    expect(api).toBeDefined();
    const health = await fetch(`${api?.url ?? ''}/healthz`, { signal: AbortSignal.timeout(10_000) });
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: 'ok' });

    // T-NET-01: the database publishes no port, every container sits on the environment network only, and every
    // published port binds to 127.0.0.1.
    const { containers, networks } = await inspectEnv(p.envId);
    expect(containers.length).toBe(2);
    expect(networks.length).toBe(1);
    for (const c of containers) {
      if (c.Config.Labels['cloudforge.component'] === 'db') {
        expect(Object.values(c.NetworkSettings.Ports).every((b) => b === null)).toBe(true);
      }
      expect(Object.keys(c.NetworkSettings.Networks)).toEqual([networks[0]]);
      for (const bindings of Object.values(c.NetworkSettings.Ports)) {
        for (const b of bindings ?? []) expect(b.HostIp).toBe('127.0.0.1');
      }
    }

    const del = await local.t.developer.agent.call('delete', local.r.orgPath(`/environments/${p.envId}`), {});
    expect(del.status).toBe(202);
    const destroyId = (del.body as { operation: { id: string } }).operation.id;
    expect((await local.runUntil(destroyId, ['succeeded', 'failed'])).status).toBe('succeeded');

    const after = await inspectEnv(p.envId);
    expect(after.containers).toEqual([]);
    expect(after.networks).toEqual([]);
  });
});
