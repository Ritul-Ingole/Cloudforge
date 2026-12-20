import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger, newId } from '@cloudforge/core';
import { createProvisionerRegistry } from '@cloudforge/provisioner';
import type { LocalDockerSettings } from '@cloudforge/provisioner';
import { afterAll, describe, expect, it } from 'vitest';
import { localFirstSeen, LOCAL_ORPHAN_GRACE_MS, scanLocalDocker } from '../src/scheduler/jobs/orphan-scan.js';
import { setupLifecycle } from './api-harness.js';
import { createHarness } from './helpers.js';

/**
 * The local_docker branch of the orphan scan (TERRAFORM_EXECUTION section 9). Docker and Terraform are the
 * test doubles in packages/test-utils; the database rows are real.
 */

const FAKE_DOCKER = fileURLToPath(
  new URL('../../../packages/test-utils/src/fake-docker.mjs', import.meta.url),
);
const FAKE_TERRAFORM = fileURLToPath(
  new URL('../../../packages/test-utils/src/fake-terraform.mjs', import.meta.url),
);
const SHA = (c: string) => c.repeat(64);

/** A wrapper named `bin` that runs a fake CLI with one scenario, cleared of the shell's variables. */
function wrapper(dir: string, name: string, fake: string, scenario: Record<string, unknown>): string {
  const scenarioPath = path.join(dir, `${name}.scenario.json`);
  writeFileSync(scenarioPath, JSON.stringify({ ...scenario, logPath: path.join(dir, `${name}.log`) }));
  const bin = path.join(dir, name);
  writeFileSync(
    bin,
    `#!/bin/sh\nexec /usr/bin/env -u PWD -u SHLVL -u OLDPWD -u _ '${process.execPath}' '${fake}' '--fake-scenario=${scenarioPath}' "$@"\n`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

/** Two containers in the fake: one labelled for a missing environment, one for an organization not in this database. */
function fakesFor(orphanOrg: string, orphanEnv: string) {
  const dir = mkdtempSync(path.join(tmpdir(), 'cf-orphan-'));
  const inspect = [
    {
      Id: SHA('c'),
      Name: '/cf-orphan-web',
      Config: {
        Labels: {
          'cloudforge.managed': 'true',
          'cloudforge.org': orphanOrg,
          'cloudforge.env': orphanEnv,
          'cloudforge.component': 'web',
        },
      },
      NetworkSettings: { Ports: {} },
      State: { Status: 'running' },
    },
  ];
  wrapper(dir, 'docker', FAKE_DOCKER, {
    version: { stdout: '29.10.2\n' },
    ps: { stdout: `${SHA('c')}\n` },
    network: { stdout: '' },
    inspect: { stdout: JSON.stringify(inspect) },
    rm: {},
  });
  const tf = wrapper(dir, 'terraform', FAKE_TERRAFORM, {
    version: { stdout: JSON.stringify({ terraform_version: '1.16.7' }) },
  });
  return { dir, tf };
}

const settingsFor = (dir: string, dataDir: string, terraformBin: string): LocalDockerSettings => ({
  enabled: true,
  terraformBin,
  dockerHost: null,
  home: dataDir,
  path: `${dir}:/usr/bin:/bin`,
  dataDir,
  modulesDir: path.resolve('../../infra/modules/local-docker'),
  providerLockFile: path.resolve('../../infra/provider-locks/local-docker/.terraform.lock.hcl'),
  postgresBaseImage: `postgres:17-alpine@sha256:${SHA('d')}`,
  logger: createLogger({ service: 'worker', level: 'error', version: '0.0.0', env: 'development' }),
});

const lc = await setupLifecycle('wk-local-orphan');
const { t, db } = lc;
const h = await createHarness({}, { td: lc.r.h.td, db: lc.r.h.deps.db });
const cleanup: string[] = [];

afterAll(() => {
  for (const dir of cleanup) rmSync(dir, { recursive: true, force: true });
});

describe('orphan scan, local_docker branch', () => {
  it('T-LIFE-12: a local orphan of this database is removed on the second sighting, and audited', async () => {
    const missingEnv = newId();
    const { dir, tf } = fakesFor(t.org.id, missingEnv);
    cleanup.push(dir);
    h.deps.adapters = createProvisionerRegistry({ localDocker: settingsFor(dir, h.deps.dataDir, tf) });

    // First sighting: counted, not removed.
    const first = await scanLocalDocker(h.deps, new AbortController().signal, h.deps.logger);
    expect(first).toMatchObject({ removed: 0, left: 1 });
    expect(localFirstSeen.size).toBeGreaterThan(0);

    // Ten minutes later the second sighting removes it.
    for (const key of localFirstSeen.keys()) {
      localFirstSeen.set(key, h.clock.now().getTime() - LOCAL_ORPHAN_GRACE_MS - 1);
    }
    const second = await scanLocalDocker(h.deps, new AbortController().signal, h.deps.logger);
    expect(second).toMatchObject({ removed: 1, left: 0 });
    const rm = readFileSync(path.join(dir, 'docker.log'), 'utf8')
      .split('\n')
      .filter((l) => l.includes('"rm"'));
    expect(rm.length).toBeGreaterThan(0);
    const audits = await db.auditEvent.findMany({
      where: { action: 'orphan.removed', organizationId: t.org.id, targetId: missingEnv },
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.outcome).toBe('success');
  });

  it('T-LIFE-12: an object whose organization is not in this database is reported, never removed', async () => {
    const { dir, tf } = fakesFor(newId(), newId());
    cleanup.push(dir);
    h.deps.adapters = createProvisionerRegistry({ localDocker: settingsFor(dir, h.deps.dataDir, tf) });
    const result = await scanLocalDocker(h.deps, new AbortController().signal, h.deps.logger);
    expect(result).toMatchObject({ removed: 0, left: 1 });
    const log = readFileSync(path.join(dir, 'docker.log'), 'utf8');
    expect(log).not.toContain('"rm"');
  });
});
