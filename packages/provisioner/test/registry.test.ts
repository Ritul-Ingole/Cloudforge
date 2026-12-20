import { AppError } from '@cloudforge/core';
import { describe, expect, it } from 'vitest';
import { createProvisionerRegistry } from '../src/index.js';
import type { ProvisionerAdapter } from '../src/index.js';
import { makeCtx, notesSimCandidate, simTarget, tempDataDir } from './helpers.js';

const registry = createProvisionerRegistry({});

describe('createProvisionerRegistry', () => {
  it('has one adapter per target kind', () => {
    expect(Object.keys(registry).sort()).toEqual(['aws', 'local_docker', 'simulated']);
    for (const [kind, adapter] of Object.entries(registry)) expect(adapter.kind).toBe(kind);
  });

  it('the simulated adapter reports itself available and recognises simulated image refs', async () => {
    const adapter = registry.simulated;
    expect(await adapter.checkAvailability(simTarget())).toEqual({ status: 'available', reason: null });
    const digest = `sha256:${'a'.repeat(64)}`;
    const ref = {
      component: 'api',
      kind: 'container' as const,
      buildKey: 'k',
      ref: `sim.invalid/api@${digest}`,
      digest,
    };
    expect(await adapter.imageExists(ref, simTarget())).toBe(true);
    expect(await adapter.imageExists({ ...ref, ref: 'docker.io/api' }, simTarget())).toBe(false);
    expect(await adapter.imageExists({ ...ref, digest: 'nope' }, simTarget())).toBe(false);
  });
});

describe.each(['local_docker', 'aws'] as const)('%s stub adapter (AC-4)', (kind) => {
  const adapter: ProvisionerAdapter = registry[kind];
  const { ctx } = makeCtx(tempDataDir());
  const candidate = notesSimCandidate();
  const target = simTarget();
  const calls: [string, () => Promise<unknown>][] = [
    ['checkAvailability', () => adapter.checkAvailability(target)],
    [
      'prepare',
      () =>
        adapter.prepare(
          {
            target,
            candidate,
            secrets: { kind: 'values', values: {} },
            buildSpecs: [],
            planId: 'p',
            action: 'create',
            source: { dir: null, commitSha: 'b'.repeat(40), repositoryId: 'r', trustedForBuild: true },
            existingImages: [],
          },
          ctx,
        ),
    ],
    [
      'apply',
      () =>
        adapter.apply(
          {
            target,
            candidate,
            images: [],
            artifact: null,
            expectedConfigDigest: 'x',
            secrets: { kind: 'values', values: {} },
          },
          ctx,
        ),
    ],
    [
      'verifyHealth',
      () => adapter.verifyHealth({ target, candidate, endpoints: [], timeoutSeconds: 1 }, ctx),
    ],
    [
      'planDestroy',
      () => adapter.planDestroy({ target, environmentId: 'e', lastAppliedCandidate: null }, ctx),
    ],
    ['destroy', () => adapter.destroy({ target, artifact: null, lastAppliedCandidate: null }, ctx)],
    ['observe', () => adapter.observe({ target, mode: 'discovery' }, ctx)],
    [
      'imageExists',
      () =>
        adapter.imageExists(
          { component: 'a', kind: 'container', buildKey: 'k', ref: 'r', digest: 'd' },
          target,
        ),
    ],
  ];

  it.each(calls)(
    '%s rejects with TARGET_UNAVAILABLE and does not throw synchronously',
    async (_name, call) => {
      let pending: Promise<unknown> | undefined;
      expect(() => {
        pending = call();
      }).not.toThrow();
      const error: unknown = await (pending as Promise<unknown>).then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(AppError);
      expect(error).toMatchObject({ code: 'TARGET_UNAVAILABLE', message: 'adapter not implemented yet' });
    },
  );
});
