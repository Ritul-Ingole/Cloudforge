import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createAwsAdapter, createAwsClients, createProvisionerRegistry } from '../src/index.js';
import type { AwsAdapterSettings, ProvisionerTarget } from '../src/index.js';

/**
 * Live guard tests for the aws adapter (T-SEC-13, CF-084).
 *
 * Changes from the CF-065 placeholder, listed in the CF-084 handoff:
 *  (i) the first test used to expect TARGET_UNAVAILABLE from the placeholder. The real adapter now refuses with
 *      TARGET_GUARD_BLOCKED, and it must not build a client or assume a role on the way. The test checks both.
 *  (ii) the second test used to forbid every AWS SDK import in the provisioner and worker sources. The aws adapter
 *       is the one place allowed to import the SDK (packages/provisioner/src/aws). The rule still forbids the worker
 *       and every other provisioner file.
 */

const REPO = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const MUTATING = ['prepare', 'apply', 'verifyHealth', 'planDestroy', 'destroy'] as const;

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (name === 'node_modules' || name === 'dist') continue;
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(ts|tsx|mjs|js)$/.test(name)) out.push(full);
  }
  return out;
}

const settingsWithLiveOff = (spies: {
  factory: ReturnType<typeof vi.fn>;
  baseSts: ReturnType<typeof vi.fn>;
}): AwsAdapterSettings => ({
  live: { enabled: false, allowedAccounts: ['123456789012'], allowedRegions: ['ap-south-1'] },
  terraformBin: '/nonexistent/terraform',
  dataDir: '/tmp/cf-live-guard-unused',
  modulesDir: '/nonexistent/modules',
  providerLockFile: '/nonexistent/lock',
  postgresBaseImage: `postgres@sha256:${'c'.repeat(64)}`,
  clientsFactory: spies.factory as never,
  baseSts: spies.baseSts as never,
});

describe('live guard (T-SEC-13)', () => {
  it('T-SEC-13 default configuration: every mutating method is refused with TARGET_GUARD_BLOCKED before any client or role exists', async () => {
    const spies = { factory: vi.fn(createAwsClients), baseSts: vi.fn() };
    const aws = createAwsAdapter(settingsWithLiveOff(spies));
    const target = {
      id: 'x',
      name: 'aws-sandbox',
      kind: 'aws' as const,
      config: {
        kind: 'aws' as const,
        accountId: '123456789012',
        region: 'ap-south-1' as const,
        allowedRegions: ['ap-south-1'],
        provisionerRoleArn: 'arn:aws:iam::123456789012:role/cloudforge-provisioner',
        executionRoleArn: 'arn:aws:iam::123456789012:role/cloudforge-ecs-execution',
        codebuildProjectName: 'cloudforge-builder',
        clusterArn: 'arn:aws:ecs:ap-south-1:123456789012:cluster/cloudforge-sandbox',
        vpcId: 'vpc-0123456789abcdef0',
        subnetIds: ['subnet-01234567', 'subnet-89abcdef'],
        ecrRepositoryUri: '123456789012.dkr.ecr.ap-south-1.amazonaws.com/cloudforge-env',
        stateBucket: 'cloudforge-state-123456789012-aps1',
        artifactsBucket: 'cloudforge-artifacts-123456789012-aps1',
        ssmPrefix: '/cloudforge' as const,
        ingressCidrs: ['203.0.113.4/32'],
        allowPublicInternet: false,
        logRetentionDays: 3 as const,
        maxConcurrentApplies: 1 as const,
      },
      enabled: true,
      liveEnabled: true,
    } as ProvisionerTarget;
    const ctx = {
      organizationId: 'o',
      environmentId: 'e',
      operationId: 'p',
      attempt: 1,
      signal: new AbortController().signal,
      isCancelRequested: () => false,
      log: () => Promise.resolve(),
      clock: { now: () => new Date() },
      dataDir: '/tmp',
    };
    const calls: Record<(typeof MUTATING)[number], () => Promise<unknown>> = {
      prepare: () =>
        aws.prepare(
          {
            target,
            candidate: {} as never,
            planId: 'p',
            action: 'create',
            source: { dir: null, commitSha: 'a', repositoryId: 'r', trustedForBuild: false },
            existingImages: [],
            secrets: { kind: 'values', values: {} },
            buildSpecs: [],
          },
          ctx,
        ),
      apply: () =>
        aws.apply(
          {
            target,
            candidate: {} as never,
            images: [],
            artifact: null,
            expectedConfigDigest: 'x',
            secrets: { kind: 'values', values: {} },
          },
          ctx,
        ),
      verifyHealth: () =>
        aws.verifyHealth({ target, candidate: {} as never, endpoints: [], timeoutSeconds: 1 }, ctx),
      planDestroy: () => aws.planDestroy({ target, environmentId: 'e', lastAppliedCandidate: null }, ctx),
      destroy: () => aws.destroy({ target, artifact: null, lastAppliedCandidate: null }, ctx),
    };
    for (const method of MUTATING) {
      await expect(calls[method](), method).rejects.toMatchObject({ code: 'TARGET_GUARD_BLOCKED' });
    }
    expect(spies.baseSts).not.toHaveBeenCalled();
    expect(spies.factory).not.toHaveBeenCalled();
  });

  it('T-SEC-13 without aws settings the registry keeps the aws adapter refusing with TARGET_UNAVAILABLE', async () => {
    const aws = createProvisionerRegistry().aws;
    await expect(aws.checkAvailability({} as never)).rejects.toMatchObject({ code: 'TARGET_UNAVAILABLE' });
    await expect(
      aws.destroy({ target: {} as never, artifact: null, lastAppliedCandidate: null }, {} as never),
    ).rejects.toMatchObject({
      code: 'TARGET_UNAVAILABLE',
    });
  });

  it('T-SEC-13 AWS SDK imports are confined to the aws adapter: none in the worker or in other provisioner files', () => {
    const adapterDir = path.join(REPO, 'packages/provisioner/src/aws');
    const scanned = [
      ...sourceFiles(path.join(REPO, 'packages/provisioner/src')),
      ...sourceFiles(path.join(REPO, 'apps/worker/src')),
    ];
    expect(scanned.length).toBeGreaterThan(10);
    const offenders = scanned
      .filter((f) => !f.startsWith(adapterDir + path.sep))
      .filter((f) => /@aws-sdk\//.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
    const inAdapter = sourceFiles(adapterDir).filter((f) => /@aws-sdk\//.test(readFileSync(f, 'utf8')));
    expect(inAdapter.length).toBeGreaterThan(0);
  });
});
