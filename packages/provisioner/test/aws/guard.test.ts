import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { assertAwsLiveAllowed, assumeProvisionerRole, ASSUME_DURATION_SECONDS } from '../../src/index.js';
import type { AssumedCredentials, GuardInput } from '../../src/index.js';
import { AWS_ACCOUNT, awsTargetConfig } from './helpers.js';
import { ASSUMED, resetAllMocks, sts, stubSts } from './adapter-harness.js';

const CREDS: AssumedCredentials = {
  accessKeyId: 'ASIATEST',
  secretAccessKey: 'secret',
  sessionToken: 'token',
  expiration: undefined,
};

/** A guard input whose AWS-facing steps are spies. `over` replaces any field. */
function guardOf(over: Partial<GuardInput> = {}) {
  const assumeRole = vi.fn(() => Promise.resolve(CREDS));
  const callerAccount = vi.fn(() => Promise.resolve(AWS_ACCOUNT));
  const input: GuardInput = {
    liveEnabledEnv: true,
    target: { liveEnabled: true, config: awsTargetConfig() },
    allowedAccounts: [AWS_ACCOUNT],
    allowedRegions: ['ap-south-1'],
    assumeRole,
    callerAccount,
    ...over,
  };
  return { input, assumeRole, callerAccount };
}

describe('AWS live guard (CF-084, TERRAFORM_EXECUTION section 12)', () => {
  beforeEach(() => {
    resetAllMocks();
  });

  it.each([
    ['CF_AWS_LIVE_ENABLED is false', { liveEnabledEnv: false }],
    ['the target is not live-enabled', { target: { liveEnabled: false, config: awsTargetConfig() } }],
    ['the account is not allowed', { allowedAccounts: ['999999999999'] }],
    ['the region is not allowed', { allowedRegions: ['us-east-1'] }],
  ])('T-SEC-13 blocks before AssumeRole when %s', async (_label, over) => {
    const { input, assumeRole, callerAccount } = guardOf(over);
    await expect(assertAwsLiveAllowed(input)).rejects.toMatchObject({ code: 'TARGET_GUARD_BLOCKED' });
    expect(assumeRole).not.toHaveBeenCalled();
    expect(callerAccount).not.toHaveBeenCalled();
  });

  it('T-SEC-13 assumes the provisioner role first, then checks the caller with the assumed role credentials', async () => {
    const order: string[] = [];
    const assumeRole = vi.fn(() => {
      order.push('assume');
      return Promise.resolve(CREDS);
    });
    const callerAccount = vi.fn((c: AssumedCredentials) => {
      order.push(`caller:${c.accessKeyId}`);
      return Promise.resolve(AWS_ACCOUNT);
    });
    const { input } = guardOf({ assumeRole, callerAccount });
    const creds = await assertAwsLiveAllowed(input);
    expect(order).toEqual(['assume', `caller:${CREDS.accessKeyId}`]);
    expect(creds).toEqual(CREDS);
  });

  it('T-SEC-13 blocks when the assumed role reports a different account', async () => {
    const { input } = guardOf({ callerAccount: vi.fn(() => Promise.resolve('999999999999')) });
    await expect(assertAwsLiveAllowed(input)).rejects.toMatchObject({ code: 'TARGET_GUARD_BLOCKED' });
  });

  it('T-SEC-13 the provisioner role is assumed for one hour, in a session named for the operation, with org and env tags', async () => {
    stubSts();
    await assumeProvisionerRole({
      sts: new STSClient({}),
      roleArn: awsTargetConfig().provisionerRoleArn,
      operationId: 'op-42',
      organizationId: '0193f6a2-0000-7000-8000-000000000001',
      environmentId: '0193f6a2-0000-7000-8000-0000000000e1',
    });
    const call = sts.commandCalls(AssumeRoleCommand)[0]?.args[0].input;
    expect(call?.RoleSessionName).toBe('cloudforge-op-42');
    expect(call?.DurationSeconds).toBe(ASSUME_DURATION_SECONDS);
    expect(call?.Tags).toEqual([
      { Key: 'cloudforge.org', Value: '0193f6a2-0000-7000-8000-000000000001' },
      { Key: 'cloudforge.env', Value: '0193f6a2-0000-7000-8000-0000000000e1' },
    ]);
  });

  it('T-SEC-13 a failed AssumeRole with no credentials is refused', async () => {
    sts.on(AssumeRoleCommand).resolves({});
    await expect(
      assumeProvisionerRole({
        sts: new STSClient({}),
        roleArn: awsTargetConfig().provisionerRoleArn,
        operationId: 'op-1',
        organizationId: 'o',
        environmentId: 'e',
      }),
    ).rejects.toMatchObject({ code: 'TARGET_GUARD_BLOCKED' });
  });

  it('T-SEC-13 AssumeRole returns the temporary credentials exactly as STS sent them', async () => {
    stubSts();
    const creds = await assumeProvisionerRole({
      sts: new STSClient({}),
      roleArn: awsTargetConfig().provisionerRoleArn,
      operationId: 'op-1',
      organizationId: 'o',
      environmentId: 'e',
    });
    expect(creds).toEqual({
      accessKeyId: ASSUMED.Credentials.AccessKeyId,
      secretAccessKey: ASSUMED.Credentials.SecretAccessKey,
      sessionToken: ASSUMED.Credentials.SessionToken,
      expiration: ASSUMED.Credentials.Expiration,
    });
  });
});
