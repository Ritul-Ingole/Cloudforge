import type { AwsTargetConfig } from './types-aws.js';
import { AdapterError } from '../types.js';
import type { AssumedCredentials } from './credentials.js';

/**
 * The AWS live guard (TERRAFORM_EXECUTION section 12, CF-084). Every AWS call of the adapter passes it first.
 *
 * Order: checks 1 to 3 need no AWS call. Only when they pass does the guard assume the provisioner role
 * (check 4 needs the assumed role). Then `GetCallerIdentity` must run with the assumed role's credentials and
 * return exactly the target account. Any failure throws `TARGET_GUARD_BLOCKED`. The worker writes the
 * `aws.guard_blocked` audit row for that code (apps/worker/src/handlers/aws-guard-audit.ts).
 */

export type GuardInput = {
  /** `CF_AWS_LIVE_ENABLED === 'true'` in the worker environment. */
  liveEnabledEnv: boolean;
  target: { liveEnabled: boolean; config: AwsTargetConfig };
  allowedAccounts: readonly string[];
  allowedRegions: readonly string[];
  /** Assumes `provisionerRoleArn`. Called only after checks 1 to 3 pass. */
  assumeRole(): Promise<AssumedCredentials>;
  /** Returns the account of the identity behind `creds`. Called only with the assumed role's credentials. */
  callerAccount(creds: AssumedCredentials): Promise<string>;
};

export function guardBlocked(reason: string): AdapterError {
  return new AdapterError('TARGET_GUARD_BLOCKED', `AWS live guard blocked the operation: ${reason}.`);
}

export async function assertAwsLiveAllowed(input: GuardInput): Promise<AssumedCredentials> {
  if (!input.liveEnabledEnv) throw guardBlocked('CF_AWS_LIVE_ENABLED is not true');
  if (!input.target.liveEnabled) throw guardBlocked('the target is not live-enabled');
  const { accountId, region } = input.target.config;
  if (!input.allowedAccounts.includes(accountId))
    throw guardBlocked('the account is not in AWS_ALLOWED_ACCOUNT_IDS');
  if (!input.allowedRegions.includes(region)) throw guardBlocked('the region is not in AWS_ALLOWED_REGIONS');

  const creds = await input.assumeRole();
  const account = await input.callerAccount(creds);
  if (account !== accountId) throw guardBlocked('the assumed role is not in the target account');
  return creds;
}
