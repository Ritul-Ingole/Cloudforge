import { appendAudit } from '@cloudforge/db';
import type { Db } from '@cloudforge/db';
import type { ProvisionerAdapter } from '@cloudforge/provisioner';
import { AdapterError } from '@cloudforge/provisioner';

/**
 * Writes the audit row `aws.guard_blocked` when the aws adapter's live guard refuses an operation (TERRAFORM_EXECUTION
 * section 12). The adapter has no database handle, so the worker wraps it: every method that carries an environment
 * context is wrapped, the refusal is recorded with the environment, and the error is rethrown unchanged.
 *
 * `imageExists` takes no environment context, so it is not wrapped; it still runs the guard inside the adapter.
 */

const WRAPPED = [
  'checkAvailability',
  'prepare',
  'apply',
  'verifyHealth',
  'planDestroy',
  'destroy',
  'observe',
] as const;

type Contexted = { organizationId: string; environmentId: string };

export function withAwsGuardAudit(adapter: ProvisionerAdapter, db: Db): ProvisionerAdapter {
  const methods = adapter as unknown as Record<
    string,
    (this: ProvisionerAdapter, input: unknown, ctx: Contexted) => Promise<unknown>
  >;
  const wrapped: ProvisionerAdapter = { ...adapter };
  for (const name of WRAPPED) {
    if (name === 'checkAvailability') continue;
    const original = methods[name];
    if (original === undefined) continue;
    (wrapped as unknown as Record<string, unknown>)[name] = async (input: unknown, ctx: Contexted) => {
      try {
        return await original.call(adapter, input, ctx);
      } catch (err) {
        if (err instanceof AdapterError && err.code === 'TARGET_GUARD_BLOCKED') {
          await appendAudit(db, {
            organizationId: ctx.organizationId,
            actor: { type: 'system', id: null },
            action: 'aws.guard_blocked',
            target: { kind: 'environment', id: ctx.environmentId },
            outcome: 'failure',
            metadata: { method: name, reason: err.message },
          });
        }
        throw err;
      }
    };
  }
  return wrapped;
}
