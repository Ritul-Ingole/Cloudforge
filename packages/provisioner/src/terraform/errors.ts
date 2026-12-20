import type { FailureCode } from '@cloudforge/contracts';
import { specFor, type TerraformCommand } from './commands.js';

export type FailureInput = {
  command: TerraformCommand;
  operation: 'apply' | 'destroy';
  /** -1 when the process was killed by a signal or did not start. */
  exitCode: number;
  timedOut: boolean;
  lockHeld: boolean;
  stalePlan: boolean;
};

/**
 * Maps one finished run to a failure code, or null for success. Timeouts win, then the stderr markers
 * (`Error acquiring the state lock`, `Saved plan is stale`), then the command's own code. `apply-plan`
 * with `operation: 'destroy'` maps to TF_DESTROY_FAILED. `validate` and `providers-schema` have no code of
 * their own in ERRORS.md section 3, so they map to TF_PLAN_FAILED.
 *
 * @see docs/specs/TERRAFORM_EXECUTION.md#7-process-execution-terraform-runner
 */
export function mapFailure(input: FailureInput): FailureCode | null {
  if (input.timedOut) return 'TF_TIMEOUT';
  const spec = specFor(input.command);
  if (input.exitCode >= 0 && spec.okExitCodes.includes(input.exitCode)) return null;
  if (input.lockHeld) return 'TF_LOCK_HELD';
  if (input.stalePlan) return 'TF_PLAN_STALE';
  if (input.command === 'apply-plan' && input.operation === 'destroy') return 'TF_DESTROY_FAILED';
  return spec.failureCode;
}
