import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { createLogger } from '@cloudforge/core';
import { afterEach, describe, expect, it } from 'vitest';
import { AdapterError, createLocalDockerAdapter, layoutOf } from '../../src/index.js';
import type {
  BuildSpec,
  ImageRef,
  LocalDockerSettings,
  PrepareInput,
  SecretMaterial,
} from '../../src/index.js';
import { makeFakeDocker, PG_BASE, type FakeDocker } from '../build/helpers.js';
import { makeCtx, tempDataDir } from '../helpers.js';
import { makeFakeTerraform, type FakeTerraform } from '../terraform/helpers.js';
import { ENV, notesLocalCandidate, ORG, TARGET } from './helpers.js';
import { tmpdir } from 'node:os';

/**
 * The local_docker adapter against the fake Terraform and fake Docker doubles. The real Docker and Terraform
 * runs are in adapter.docker.test.ts, which is not part of the gates.
 *
 * @see docs/specs/TERRAFORM_EXECUTION.md
 */

const REPO = path.resolve(import.meta.dirname, '../../../..');
const PLAN_JSON = JSON.stringify({
  format_version: '1.2',
  terraform_version: '1.16.7',
  resource_changes: [],
});
const VERSION_JSON = JSON.stringify({ terraform_version: '1.16.7' });
const ZERO = '0'.repeat(64);

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

type Fakes = { tf: FakeTerraform; docker: FakeDocker; snapshot: string };

/** Fake Terraform and Docker with scenarios that succeed. The fake docker puts its binary on the test PATH. */
function fakes(overrides: { tf?: Record<string, unknown>; docker?: Record<string, unknown> } = {}): Fakes {
  const tf = makeFakeTerraform(() => ({
    version: { stdout: VERSION_JSON },
    init: {},
    plan: { planContent: 'FAKE-PLAN\n' },
    show: { stdout: PLAN_JSON },
    apply: {},
    ...overrides.tf,
  }));
  const docker = makeFakeDocker(() => ({
    version: { stdout: '29.10.2\n' },
    image: { exitCode: 0 },
    build: { iid: 'sha256:' + 'c'.repeat(64) },
    ps: { stdout: '' },
    network: { stdout: '' },
    ...overrides.docker,
  }));
  cleanups.push(() => {
    rmSync(tf.dir, { recursive: true, force: true });
    rmSync(docker.dir, { recursive: true, force: true });
  });
  const snapshot = mkdtempSync(path.join(tmpdir(), 'cf-snap-'));
  cleanups.push(() => {
    rmSync(snapshot, { recursive: true, force: true });
  });
  for (const dir of ['api', 'web']) {
    mkdirSync(path.join(snapshot, dir), { recursive: true });
    writeFileSync(path.join(snapshot, dir, 'Dockerfile'), 'FROM scratch\n');
  }
  return { tf, docker, snapshot };
}

function settingsFor(
  f: Fakes,
  dataDir: string,
  over: Partial<LocalDockerSettings> = {},
): LocalDockerSettings {
  return {
    enabled: true,
    terraformBin: f.tf.bin,
    dockerHost: null,
    home: dataDir,
    path: `${f.docker.dir}:/usr/bin:/bin`,
    dataDir,
    modulesDir: path.join(REPO, 'infra/modules/local-docker'),
    providerLockFile: path.join(REPO, 'infra/provider-locks/local-docker/.terraform.lock.hcl'),
    postgresBaseImage: PG_BASE,
    logger: createLogger({ service: 'worker', level: 'error', version: '0.0.0', env: 'development' }),
    ...over,
  };
}

function specsFor(f: Fakes): BuildSpec[] {
  const base = { trusted: true, commitSha: 'b'.repeat(40), snapshotDir: f.snapshot };
  return [
    {
      ...base,
      component: 'api',
      kind: 'container',
      buildKey: 'k-api',
      context: 'api',
      dockerfile: 'Dockerfile',
      seedSql: null,
    },
    {
      ...base,
      component: 'web',
      kind: 'container',
      buildKey: 'k-web',
      context: 'web',
      dockerfile: 'Dockerfile',
      seedSql: null,
    },
    {
      ...base,
      component: 'db',
      kind: 'postgres',
      buildKey: 'k-db',
      snapshotDir: null,
      context: null,
      dockerfile: 'Dockerfile',
      seedSql: 'CREATE TABLE notes (id int);\n',
    },
  ];
}

const SECRETS: SecretMaterial = {
  kind: 'values',
  values: { 'env:pg-db-password': 'pw-value-DO-NOT-LEAK-1234' },
};

function prepareInput(f: Fakes, over: Partial<PrepareInput> = {}): PrepareInput {
  const candidate = notesLocalCandidate();
  return {
    target: TARGET,
    candidate,
    planId: '0193f6a2-0000-7000-8000-0000000000a1',
    action: 'create',
    source: { dir: f.snapshot, commitSha: 'b'.repeat(40), repositoryId: 'r1', trustedForBuild: true },
    existingImages: [],
    secrets: SECRETS,
    buildSpecs: specsFor(f),
    ...over,
  };
}

const BUILD_CALLS = (f: Fakes) =>
  f.docker.calls().filter((c) => c.event === 'start' && c.args?.[0] === 'build');

describe('local_docker adapter', () => {
  it('T-TF-04 gives the same configuration digest and plan digest for the same input twice', async () => {
    const dataDir = tempDataDir();
    const f = fakes();
    const adapter = createLocalDockerAdapter(settingsFor(f, dataDir));
    const { ctx } = makeCtx(dataDir);
    const first = await adapter.prepare(prepareInput(f), ctx);
    const second = await adapter.prepare(prepareInput(f), ctx);
    expect(second.configDigest).toBe(first.configDigest);
    expect(second.executionPlanDigest).toBe(first.executionPlanDigest);
    expect(first.configDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('T-BLD-03 reuses an image found by build key and builds only the rest', async () => {
    const dataDir = tempDataDir();
    const f = fakes();
    const adapter = createLocalDockerAdapter(settingsFor(f, dataDir));
    const { ctx } = makeCtx(dataDir);
    const reused: ImageRef = {
      component: 'api',
      kind: 'container',
      buildKey: 'k-api',
      ref: 'sha256:' + 'e'.repeat(64),
      digest: 'sha256:' + 'e'.repeat(64),
    };
    const out = await adapter.prepare(prepareInput(f, { existingImages: [reused] }), ctx);
    expect(BUILD_CALLS(f)).toHaveLength(2);
    const api = out.images.find((i) => i.component === 'api');
    expect(api?.reused).toBe(true);
    expect(api?.digest).toBe(reused.digest);
    expect(out.images.find((i) => i.component === 'web')?.reused).toBe(false);
  });

  it('keeps the secret values out of the saved sidecar and the summary', async () => {
    const dataDir = tempDataDir();
    const f = fakes();
    const adapter = createLocalDockerAdapter(settingsFor(f, dataDir));
    const { ctx } = makeCtx(dataDir);
    const out = await adapter.prepare(prepareInput(f), ctx);
    expect(JSON.stringify(out.summary)).not.toContain('pw-value-DO-NOT-LEAK');
    const sidecar = readFileSync(layoutOf(dataDir, ORG, ENV).sidecarFile, 'utf8');
    expect(sidecar).not.toContain('pw-value-DO-NOT-LEAK');
    // The plan command is the only one that receives the secrets, and it receives them as TF_VAR_cf_secrets.
    const plan = f.tf.calls().find((c) => c.event === 'start' && c.args?.includes('plan'));
    expect(plan?.env?.TF_VAR_cf_secrets).toContain('pw-value-DO-NOT-LEAK');
    const init = f.tf.calls().find((c) => c.event === 'start' && c.args?.includes('init'));
    expect(init?.env).not.toHaveProperty('TF_VAR_cf_secrets');
  });

  it('saves the plan with mode 0600 in a 0700 directory, and nothing is left in the workroot', async () => {
    const dataDir = tempDataDir();
    const f = fakes();
    const adapter = createLocalDockerAdapter(settingsFor(f, dataDir));
    const { ctx } = makeCtx(dataDir);
    const out = await adapter.prepare(prepareInput(f), ctx);
    const layout = layoutOf(dataDir, ORG, ENV);
    expect(statSync(layout.planDir).mode & 0o777).toBe(0o700);
    expect(statSync(layout.planFile).mode & 0o777).toBe(0o600);
    expect(statSync(layout.sidecarFile).mode & 0o777).toBe(0o600);
    expect(out.artifact?.uri).toBe(layout.planFile);
    expect(existsSync(layout.workRoot) ? readdirSync(layout.workRoot) : []).toEqual([]);
  });

  it('applies the saved plan and removes it afterwards', async () => {
    const dataDir = tempDataDir();
    const f = fakes();
    const adapter = createLocalDockerAdapter(settingsFor(f, dataDir));
    const { ctx } = makeCtx(dataDir);
    const prepared = await adapter.prepare(prepareInput(f), ctx);
    await adapter.apply(
      {
        target: TARGET,
        candidate: notesLocalCandidate(),
        images: [],
        artifact: null,
        expectedConfigDigest: prepared.configDigest,
        secrets: SECRETS,
      },
      ctx,
    );
    const applied = f.tf.calls().find((c) => c.event === 'planFile') as { content?: string } | undefined;
    expect(applied?.content).toBe('FAKE-PLAN\n');
    expect(existsSync(layoutOf(dataDir, ORG, ENV).planFile)).toBe(false);
  });

  it('refuses an apply whose configuration digest is not the approved one', async () => {
    const dataDir = tempDataDir();
    const f = fakes();
    const adapter = createLocalDockerAdapter(settingsFor(f, dataDir));
    const { ctx } = makeCtx(dataDir);
    await adapter.prepare(prepareInput(f), ctx);
    await expect(
      adapter.apply(
        {
          target: TARGET,
          candidate: notesLocalCandidate(),
          images: [],
          artifact: null,
          expectedConfigDigest: ZERO,
          secrets: SECRETS,
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'APPROVAL_INVALID_AT_EXECUTION' });
  });

  it('refuses an apply when the saved plan file changed, before terraform apply runs', async () => {
    const dataDir = tempDataDir();
    const f = fakes();
    const adapter = createLocalDockerAdapter(settingsFor(f, dataDir));
    const { ctx } = makeCtx(dataDir);
    const prepared = await adapter.prepare(prepareInput(f), ctx);
    writeFileSync(layoutOf(dataDir, ORG, ENV).planFile, 'TAMPERED-PLAN\n');
    await expect(
      adapter.apply(
        {
          target: TARGET,
          candidate: notesLocalCandidate(),
          images: [],
          artifact: null,
          expectedConfigDigest: prepared.configDigest,
          secrets: SECRETS,
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'APPROVAL_INVALID_AT_EXECUTION' });
    // `planFile` is what the fake Terraform records when `apply` reads a saved plan.
    expect(f.tf.calls().filter((c) => c.event === 'planFile')).toHaveLength(0);
  });

  it('refuses an apply after a secret changed, with TF_PLAN_STALE', async () => {
    const dataDir = tempDataDir();
    const f = fakes();
    const adapter = createLocalDockerAdapter(settingsFor(f, dataDir));
    const { ctx } = makeCtx(dataDir);
    const prepared = await adapter.prepare(prepareInput(f), ctx);
    const changed: SecretMaterial = { kind: 'values', values: { 'env:pg-db-password': 'rotated-value' } };
    const err = await adapter
      .apply(
        {
          target: TARGET,
          candidate: notesLocalCandidate(),
          images: [],
          artifact: null,
          expectedConfigDigest: prepared.configDigest,
          secrets: changed,
        },
        ctx,
      )
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AdapterError);
    expect((err as AdapterError).code).toBe('TF_PLAN_STALE');
  });

  it('T-LIFE-12 plans a destroy as empty when the environment has no state', async () => {
    const dataDir = tempDataDir();
    const f = fakes();
    const adapter = createLocalDockerAdapter(settingsFor(f, dataDir));
    const { ctx } = makeCtx(dataDir);
    const planned = await adapter.planDestroy(
      { target: TARGET, environmentId: ENV, lastAppliedCandidate: null },
      ctx,
    );
    expect(planned.empty).toBe(true);
    expect(planned.artifact).toBeNull();
    expect(f.tf.calls().some((c) => c.event === 'start' && c.args?.includes('plan'))).toBe(false);
  });

  it('refuses a health path that local_docker does not accept, before any build', async () => {
    const dataDir = tempDataDir();
    const f = fakes();
    const adapter = createLocalDockerAdapter(settingsFor(f, dataDir));
    const { ctx } = makeCtx(dataDir);
    const candidate = notesLocalCandidate();
    const api = candidate.ir.moduleInstances.find((m) => m.instance === 'api');
    if (api === undefined) throw new Error('fixture has no api');
    api.inputs.health_path = '/healthz?x=1';
    const err = await adapter.prepare(prepareInput(f, { candidate }), ctx).catch((e: unknown) => e);
    expect((err as AdapterError).code).toBe('TF_PLAN_FAILED');
    expect((err as AdapterError).message).toContain('health path');
    expect(BUILD_CALLS(f)).toHaveLength(0);
  });

  it('removes the containers and networks of one environment with its labels', async () => {
    const dataDir = tempDataDir();
    const labels = (env: string): Record<string, string> => ({
      'cloudforge.managed': 'true',
      'cloudforge.org': ORG,
      'cloudforge.env': env,
    });
    const f = fakes({
      docker: {
        objects: [
          { kind: 'container', id: 'a'.repeat(64), name: 'mine', labels: labels(ENV) },
          { kind: 'network', id: 'b'.repeat(64), name: 'mine-net', labels: labels(ENV) },
          { kind: 'container', id: 'c'.repeat(64), name: 'other', labels: labels('other-env') },
        ],
      },
    });
    const adapter = createLocalDockerAdapter(settingsFor(f, dataDir));
    const { ctx } = makeCtx(dataDir);
    const result = await adapter.removeLeftovers?.({ organizationId: ORG, environmentId: ENV }, ctx);
    expect(result?.removed).toBe(2);
    const starts = f.docker.calls().filter((c) => c.event === 'start');
    const rm = starts.find((c) => c.args?.[0] === 'rm');
    expect(rm?.args).toEqual(['rm', '-f', '-v', 'a'.repeat(64)]);
    const networkRm = starts.find((c) => c.args?.[0] === 'network' && c.args[1] === 'rm');
    expect(networkRm?.args).toEqual(['network', 'rm', 'b'.repeat(64)]);
    const listing = starts.find((c) => c.args?.[0] === 'ps')?.args ?? [];
    expect(listing.filter((_, i) => listing[i - 1] === '--filter')).toEqual([
      'label=cloudforge.managed=true',
      `label=cloudforge.org=${ORG}`,
      `label=cloudforge.env=${ENV}`,
    ]);
  });

  describe('availability', () => {
    it('reports the disabled flag and how to enable it', async () => {
      const dataDir = tempDataDir();
      const f = fakes();
      const adapter = createLocalDockerAdapter(settingsFor(f, dataDir, { enabled: false }));
      const a = await adapter.checkAvailability(TARGET);
      expect(a.status).toBe('unavailable');
      expect(a.reason).toContain('LOCAL_DOCKER_ENABLED=true');
    });

    it('refuses a tcp DOCKER_HOST and says to use a local socket', async () => {
      const dataDir = tempDataDir();
      const f = fakes();
      const adapter = createLocalDockerAdapter(
        settingsFor(f, dataDir, { dockerHost: 'tcp://127.0.0.1:2375' }),
      );
      const a = await adapter.checkAvailability(TARGET);
      expect(a.reason).toContain('unix://');
      expect(a.reason).toContain('127.0.0.1');
    });

    it('says how to fix a missing Terraform binary', async () => {
      const dataDir = tempDataDir();
      const f = fakes();
      const adapter = createLocalDockerAdapter(
        settingsFor(f, dataDir, { terraformBin: path.join(dataDir, 'no-such-terraform') }),
      );
      const a = await adapter.checkAvailability(TARGET);
      expect(a.reason).toContain('TERRAFORM_BIN');
    });

    it('says the daemon is down when docker version fails', async () => {
      const dataDir = tempDataDir();
      const f = fakes({
        docker: { version: { exitCode: 1, stderr: 'Cannot connect to the Docker daemon' } },
      });
      const adapter = createLocalDockerAdapter(settingsFor(f, dataDir));
      const a = await adapter.checkAvailability(TARGET);
      expect(a.reason).toContain('Docker daemon is not reachable');
    });

    it('is available with Terraform 1.16 and a running daemon', async () => {
      const dataDir = tempDataDir();
      const f = fakes();
      const adapter = createLocalDockerAdapter(settingsFor(f, dataDir));
      expect(await adapter.checkAvailability(TARGET)).toEqual({ status: 'available', reason: null });
    });
  });
});
