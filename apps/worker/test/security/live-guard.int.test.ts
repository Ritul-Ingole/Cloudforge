import { createProvisionerRegistry } from '@cloudforge/provisioner';
import { describe, expect, it } from 'vitest';

/**
 * CF-078, T-SEC-13: the aws adapter of the registry cannot do anything yet. The `TARGET_GUARD_BLOCKED` half of
 * T-SEC-13 belongs to CF-084, which replaces the stub and must update this test. It lives here because `apps/api`
 * may not import the provisioner.
 */
describe('T-SEC-13 aws adapter', () => {
  it('T-SEC-13: every method of the aws adapter rejects with TARGET_UNAVAILABLE', async () => {
    const adapter = createProvisionerRegistry().aws as unknown as Record<string, unknown>;
    const methods = Object.entries(adapter).filter(([, value]) => typeof value === 'function');
    expect(methods.map(([name]) => name)).toEqual(
      expect.arrayContaining(['prepare', 'apply', 'planDestroy', 'destroy']),
    );
    for (const [name, method] of methods) {
      await expect((method as () => Promise<unknown>)(), name).rejects.toMatchObject({
        code: 'TARGET_UNAVAILABLE',
      });
    }
  });
});
