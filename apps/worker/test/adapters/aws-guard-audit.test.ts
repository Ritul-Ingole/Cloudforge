import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { ProvisionerAdapter } from '@cloudforge/provisioner';
import { AdapterError } from '@cloudforge/provisioner';

const appendAudit = vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve());
vi.mock('@cloudforge/db', () => ({ appendAudit: (...args: unknown[]) => appendAudit(...args) }));

const { withAwsGuardAudit } = await import('../../src/adapters/aws-guard-audit.js');

const CTX = { organizationId: 'org-1', environmentId: 'env-1' };

function fakeAdapter(error: Error): ProvisionerAdapter {
  const reject = () => Promise.reject(error);
  return {
    kind: 'aws',
    checkAvailability: () => Promise.resolve({ status: 'unavailable', reason: 'off' }),
    prepare: reject,
    apply: reject,
    verifyHealth: reject,
    planDestroy: reject,
    destroy: reject,
    observe: reject,
    imageExists: () => Promise.resolve(false),
  } as unknown as ProvisionerAdapter;
}

describe('aws guard audit (CF-084, TERRAFORM_EXECUTION section 12)', () => {
  beforeEach(() => appendAudit.mockClear());

  it('T-SEC-13 a guard refusal writes the aws.guard_blocked audit row for the environment and rethrows it', async () => {
    const guard = new AdapterError('TARGET_GUARD_BLOCKED', 'AWS live guard blocked the operation: x.');
    const adapter = withAwsGuardAudit(fakeAdapter(guard), {} as never);
    await expect(adapter.apply({} as never, CTX as never)).rejects.toBe(guard);
    expect(appendAudit).toHaveBeenCalledTimes(1);
    expect(appendAudit.mock.calls[0]?.[1]).toMatchObject({
      organizationId: 'org-1',
      action: 'aws.guard_blocked',
      target: { kind: 'environment', id: 'env-1' },
      outcome: 'failure',
      metadata: { method: 'apply' },
    });
  });

  it('other failures are rethrown without an audit row', async () => {
    const other = new AdapterError('TF_APPLY_FAILED', 'apply failed');
    const adapter = withAwsGuardAudit(fakeAdapter(other), {} as never);
    await expect(adapter.apply({} as never, CTX as never)).rejects.toBe(other);
    expect(appendAudit).not.toHaveBeenCalled();
  });
});
