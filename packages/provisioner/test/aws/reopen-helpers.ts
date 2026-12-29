import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { awsCandidate, awsTargetConfig, AWS_ENV } from './helpers.js';
import { createAwsAdapter } from '../../src/index.js';
import type { ApplyInput, PrepareInput, ProvisionerTarget, AdapterContext } from '../../src/index.js';
import type { TerraformCommand } from '../../src/terraform/commands.js';
import type { TerraformRunOptions, TerraformRunResult } from '../../src/terraform/runner.js';
import {
  ctxOf,
  DIGEST,
  moduleTree,
  settingsOf,
  snapshotDir,
  stubSts,
  targetOf,
  tempDataDir,
} from './adapter-harness.js';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { BatchGetBuildsCommand, StartBuildCommand } from '@aws-sdk/client-codebuild';
import { AddTagsToResourceCommand, PutParameterCommand } from '@aws-sdk/client-ssm';
import { codebuild, s3, ssm } from './adapter-harness.js';

/**
 * Shared setup for the CF-084 reopen tests: a data folder, the module tree, a candidate, the build specs, and mocked
 * AWS. `run` replaces Terraform; `now` and `sleep` share one fake clock, so timeouts are tested without waiting.
 */

export const PLAN = Buffer.from('saved-plan-bytes');
export const KEYS = ['env:pg-db-password', 'env:conn-api-DATABASE_URL'];

export type Fixture = {
  root: string;
  dataDir: string;
  modulesDir: string;
  providerLockFile: string;
  specs: Awaited<ReturnType<typeof makeSpecs>>;
};

export async function makeFixture(): Promise<Fixture> {
  const root = await tempDataDir();
  const modules = await moduleTree(root);
  return { root, dataDir: path.join(root, 'data'), ...modules, specs: await makeSpecs(root) };
}

export async function makeSpecs(root: string) {
  const web = await snapshotDir(root, 'web');
  const api = await snapshotDir(root, 'api');
  const base = { snapshotDir: null, context: null, trusted: true, commitSha: 'b'.repeat(40) };
  return [
    {
      ...base,
      component: 'web',
      kind: 'container' as const,
      buildKey: 'buildkey-web-0001',
      snapshotDir: web,
      dockerfile: 'Dockerfile',
      seedSql: null,
    },
    {
      ...base,
      component: 'api',
      kind: 'container' as const,
      buildKey: 'buildkey-api-0001',
      snapshotDir: api,
      dockerfile: 'Dockerfile',
      seedSql: null,
    },
    {
      ...base,
      component: 'db',
      kind: 'postgres' as const,
      buildKey: 'buildkey-db-00001',
      dockerfile: 'Dockerfile',
      seedSql: 'SELECT 1;',
    },
  ];
}

export function stubBuilds(): void {
  codebuild.on(StartBuildCommand).resolves({ build: { id: 'build-1' } });
  codebuild.on(BatchGetBuildsCommand).resolves({
    builds: [
      { buildStatus: 'SUCCEEDED', exportedEnvironmentVariables: [{ name: 'IMAGE_DIGEST', value: DIGEST }] },
    ],
  });
  s3.on(PutObjectCommand).resolves({});
}

export function stubApplyAws(): void {
  s3.on(GetObjectCommand).resolves({
    Body: { transformToByteArray: () => Promise.resolve(new Uint8Array(PLAN)) } as never,
  });
  ssm.on(PutParameterCommand).resolves({});
  ssm.on(AddTagsToResourceCommand).resolves({});
}

export type Clock = { now(): number; advance(ms: number): void };
export function fakeClock(start = 0): Clock {
  let t = start;
  return { now: () => t, advance: (ms) => (t += ms) };
}

export type RunStub = (cmd: TerraformCommand, opts: TerraformRunOptions) => Promise<TerraformRunResult>;

/** Terraform stub. `plan` writes the saved plan; `show-plan` returns the passing fixture; others succeed. */
export function okRun(
  extra?: (cmd: TerraformCommand, opts: TerraformRunOptions) => Promise<void> | void,
): RunStub {
  return async (cmd, opts) => {
    if (cmd === 'plan') await writeFile(path.join(opts.workdir, 'tfplan'), PLAN);
    if (cmd === 'plan-destroy')
      await writeFile(path.join(opts.workdir, opts.planFile ?? 'destroy.tfplan'), PLAN);
    await extra?.(cmd, opts);
    const stdout = cmd === 'show-plan' ? await readFile(PASS_PLAN, 'utf8') : '';
    return {
      exitCode: 0,
      signal: null,
      stdout,
      stderrTail: [],
      durationMs: 0,
      failure: null,
      interrupted: null,
    };
  };
}
const PASS_PLAN = path.resolve(
  import.meta.dirname,
  '../../../compiler/test/policy/fixtures/aws-plans/pass.json',
);

export function adapterFor(fx: Fixture, opts: { run: RunStub; clock?: Clock; live?: boolean }) {
  const clock = opts.clock ?? fakeClock(0);
  const base = settingsOf({
    dataDir: fx.dataDir,
    modulesDir: fx.modulesDir,
    providerLockFile: fx.providerLockFile,
    run: opts.run,
    live: opts.live ?? true,
  });
  return createAwsAdapter({
    ...base,
    now: () => clock.now(),
    sleep: (ms: number) => {
      clock.advance(ms);
      return Promise.resolve();
    },
  });
}

export function prepareInput(
  fx: Fixture,
  specs = fx.specs,
  target: ProvisionerTarget = targetOf(),
): PrepareInput {
  return {
    target,
    candidate: awsCandidate(),
    planId: 'plan-1',
    action: 'create',
    source: { dir: null, commitSha: 'b'.repeat(40), repositoryId: 'r', trustedForBuild: true },
    existingImages: [],
    secrets: { kind: 'values', values: {} },
    buildSpecs: specs,
  };
}

export function applyInput(
  expected: string,
  secrets: Record<string, string>,
  target = targetOf(),
): ApplyInput {
  return {
    target,
    candidate: awsCandidate(),
    images: [],
    artifact: null,
    expectedConfigDigest: expected,
    secrets: { kind: 'values', values: secrets },
  };
}

export const secretValues = () => Object.fromEntries(KEYS.map((k) => [k, `v-${k}`]));

export function ctx(fx: Fixture): AdapterContext {
  return ctxOf(fx.dataDir);
}

export const CONFIG = awsTargetConfig();
export { AWS_ENV, S3Client, stubSts };
