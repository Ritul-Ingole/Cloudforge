import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createLogger } from '@cloudforge/core';
import { afterEach, describe, expect, it } from 'vitest';
import { AdapterError, AdapterProcessCrash, createLocalDockerAdapter } from '../../src/index.js';
import type { LocalDockerSettings, PrepareInput } from '../../src/index.js';
import { makeFakeDocker, PG_BASE } from '../build/helpers.js';
import { makeCtx, tempDataDir } from '../helpers.js';
import { makeFakeTerraform, type FakeTerraform } from '../terraform/helpers.js';
import { notesLocalCandidate, TARGET } from './helpers.js';

/**
 * How an outside signal, a cancel and a plain failure reach the adapter's error codes (CF-065 adapter `terraform`
 * helper and the runner mapping). The fake Terraform hangs in `plan` or `apply-plan`; the test ends it.
 */

const run = promisify(execFile);
const REPO = path.resolve(import.meta.dirname, '../../../..');
const VERSION_JSON = JSON.stringify({ terraform_version: '1.16.7' });
const PLAN_JSON = JSON.stringify({
  format_version: '1.2',
  terraform_version: '1.16.7',
  resource_changes: [],
});

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function rig(tf: Record<string, unknown>) {
  const dataDir = tempDataDir();
  const fakeTf: FakeTerraform = makeFakeTerraform(() => ({
    version: { stdout: VERSION_JSON },
    init: {},
    plan: {},
    show: { stdout: PLAN_JSON },
    apply: {},
    ...tf,
  }));
  const docker = makeFakeDocker(() => ({
    version: { stdout: '29.10.2\n' },
    image: { exitCode: 0 },
    build: { iid: `sha256:${'c'.repeat(64)}` },
  }));
  const snap = mkdtempSync(path.join(tmpdir(), 'cf-sig-'));
  for (const dir of ['api', 'web']) {
    mkdirSync(path.join(snap, dir), { recursive: true });
    writeFileSync(path.join(snap, dir, 'Dockerfile'), 'FROM scratch\n');
  }
  cleanups.push(() => {
    rmSync(fakeTf.dir, { recursive: true, force: true });
    rmSync(docker.dir, { recursive: true, force: true });
    rmSync(snap, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  });
  const settings: LocalDockerSettings = {
    enabled: true,
    terraformBin: fakeTf.bin,
    dockerHost: null,
    home: dataDir,
    path: `${docker.dir}:/usr/bin:/bin`,
    dataDir,
    modulesDir: path.join(REPO, 'infra/modules/local-docker'),
    providerLockFile: path.join(REPO, 'infra/provider-locks/local-docker/.terraform.lock.hcl'),
    postgresBaseImage: PG_BASE,
    logger: createLogger({ service: 'worker', level: 'error', version: '0.0.0', env: 'development' }),
  };
  return { fakeTf, settings, dataDir, snap };
}

const input = (snap: string): PrepareInput => ({
  target: TARGET,
  candidate: notesLocalCandidate(),
  planId: '0193f6a2-0000-7000-8000-0000000000a1',
  action: 'create',
  source: { dir: snap, commitSha: 'b'.repeat(40), repositoryId: 'r1', trustedForBuild: true },
  existingImages: [],
  secrets: { kind: 'values', values: { 'env:pg-db-password': 'pw' } },
  buildSpecs: [
    {
      component: 'api',
      kind: 'container',
      buildKey: 'k-api',
      snapshotDir: snap,
      context: 'api',
      dockerfile: 'Dockerfile',
      seedSql: null,
      trusted: true,
      commitSha: 'b'.repeat(40),
    },
    {
      component: 'web',
      kind: 'container',
      buildKey: 'k-web',
      snapshotDir: snap,
      context: 'web',
      dockerfile: 'Dockerfile',
      seedSql: null,
      trusted: true,
      commitSha: 'b'.repeat(40),
    },
    {
      component: 'db',
      kind: 'postgres',
      buildKey: 'k-db',
      snapshotDir: null,
      context: null,
      dockerfile: 'Dockerfile',
      seedSql: 'SELECT 1;\n',
      trusted: true,
      commitSha: 'b'.repeat(40),
    },
  ],
});

/**
 * Sends SIGKILL to the process group of the fake Terraform child of THIS process whose argv contains `needle`, once it
 * exists. Scoped with `pgrep -P`, so a stale fake from another run is never the target.
 */
async function killChildWhenRunning(needle: string): Promise<void> {
  for (let i = 0; i < 300; i += 1) {
    try {
      const { stdout } = await run('pgrep', ['-P', String(process.pid), '-f', needle]);
      const pid = Number(stdout.trim().split('\n')[0]);
      if (Number.isInteger(pid) && pid > 0) {
        process.kill(-pid, 'SIGKILL');
        return;
      }
    } catch {
      // Not started yet.
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('the fake terraform child never started');
}

/** Kills every fake Terraform child of this process, so a failed test cannot leave a hung process behind. */
async function killOwnChildren(): Promise<void> {
  try {
    const { stdout } = await run('pgrep', ['-P', String(process.pid), '-f', 'fake-terraform.mjs']);
    for (const line of stdout.trim().split('\n')) {
      const pid = Number(line);
      if (Number.isInteger(pid) && pid > 0) process.kill(-pid, 'SIGKILL');
    }
  } catch {
    // None left.
  }
}

afterEach(async () => {
  await killOwnChildren();
});

describe('local_docker signal and failure mapping', () => {
  it(
    'T-LIFE-12 an outside SIGKILL during apply-plan is AdapterProcessCrash (outcome unknown)',
    { timeout: 60_000 },
    async () => {
      const { settings, dataDir, snap } = rig({ 'apply-plan': {}, apply: { hang: true } });
      const adapter = createLocalDockerAdapter(settings);
      const { ctx } = makeCtx(dataDir);
      const prepared = await adapter.prepare(input(snap), ctx);
      // Saved apply: the fake hangs on `apply` (argv contains " apply -input=false").
      const run$ = adapter.apply(
        {
          target: TARGET,
          candidate: notesLocalCandidate(),
          images: [],
          artifact: null,
          expectedConfigDigest: prepared.configDigest,
          secrets: { kind: 'values', values: { 'env:pg-db-password': 'pw' } },
        },
        ctx,
      );
      const kill = killChildWhenRunning('fake-terraform.mjs --fake-scenario=.* apply -input=false');
      const err = await run$.catch((e: unknown) => e);
      await kill;
      expect(err).toBeInstanceOf(AdapterProcessCrash);
    },
  );

  it('a cancel during plan is CANCELLED', { timeout: 60_000 }, async () => {
    const { settings, dataDir, snap } = rig({ plan: { hang: true } });
    const adapter = createLocalDockerAdapter(settings);
    const { ctx, abort } = makeCtx(dataDir);
    const run$ = adapter.prepare(input(snap), ctx);
    setTimeout(() => {
      abort.abort();
    }, 1500);
    const err = await run$.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AdapterError);
    expect((err as AdapterError).code).toBe('CANCELLED');
  });

  it('a plain non-zero exit of apply-plan is TF_APPLY_FAILED', { timeout: 60_000 }, async () => {
    const { settings, dataDir, snap } = rig({ apply: { exitCode: 1, stderr: 'Error: boom\n' } });
    const adapter = createLocalDockerAdapter(settings);
    const { ctx } = makeCtx(dataDir);
    const prepared = await adapter.prepare(input(snap), ctx);
    const err = await adapter
      .apply(
        {
          target: TARGET,
          candidate: notesLocalCandidate(),
          images: [],
          artifact: null,
          expectedConfigDigest: prepared.configDigest,
          secrets: { kind: 'values', values: { 'env:pg-db-password': 'pw' } },
        },
        ctx,
      )
      .catch((e: unknown) => e);
    expect((err as AdapterError).code).toBe('TF_APPLY_FAILED');
  });

  it(
    'an outside SIGKILL during plan stays TF_PLAN_FAILED, not an outcome-unknown crash',
    { timeout: 60_000 },
    async () => {
      const { settings, dataDir, snap } = rig({ plan: { hang: true } });
      const adapter = createLocalDockerAdapter(settings);
      const { ctx } = makeCtx(dataDir);
      const run$ = adapter.prepare(input(snap), ctx);
      const kill = killChildWhenRunning('fake-terraform.mjs --fake-scenario=.* plan -input=false');
      const err = await run$.catch((e: unknown) => e);
      await kill;
      expect(err).toBeInstanceOf(AdapterError);
      expect(err).not.toBeInstanceOf(AdapterProcessCrash);
      expect((err as AdapterError).code).toBe('TF_PLAN_FAILED');
    },
  );
});
