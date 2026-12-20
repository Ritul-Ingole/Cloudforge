import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createProvisionerRegistry } from '../src/index.js';
import type { ProvisionerTarget } from '../src/index.js';

/**
 * Live guard, the placeholder for T-SEC-13 (until CF-084 builds the AWS adapter and its real guard).
 *
 * Two checks, both real today:
 *  (i) every mutating method of the registry's `aws` adapter rejects, so an AWS target cannot mutate anything in
 *      an ordinary test run;
 *  (ii) no AWS SDK import exists in the provisioner or worker sources. The SQS client in `@cloudforge/queue` is the
 *      only AWS SDK user, and it is not scanned here.
 *
 * CF-066 presupposes the CF-084 guard. Until CF-084 replaces this file, nothing blocks AWS client construction.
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

describe('live guard (placeholder for T-SEC-13, replaced by CF-084)', () => {
  it('T-SEC-13 placeholder: every mutating method of the aws adapter rejects before anything runs', async () => {
    const aws = createProvisionerRegistry().aws;
    const target = {
      id: 'x',
      name: 'aws-sandbox',
      kind: 'aws' as const,
      config: { kind: 'aws' as const, allowedAccountIds: [], allowedRegions: [], maxConcurrentApplies: 1 },
      enabled: true,
      liveEnabled: true,
    } as unknown as ProvisionerTarget;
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
      await expect(calls[method]()).rejects.toMatchObject({ code: 'TARGET_UNAVAILABLE' });
    }
  });

  it('T-SEC-13 placeholder: no AWS SDK import exists in the provisioner or worker sources', () => {
    const scanned = [
      ...sourceFiles(path.join(REPO, 'packages/provisioner/src')),
      ...sourceFiles(path.join(REPO, 'apps/worker/src')),
    ];
    expect(scanned.length).toBeGreaterThan(10);
    const offenders = scanned.filter((f) => /@aws-sdk\//.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });
});
