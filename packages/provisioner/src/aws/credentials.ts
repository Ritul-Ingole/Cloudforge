import { AssumeRoleCommand } from '@aws-sdk/client-sts';
import type { STSClient } from '@aws-sdk/client-sts';
import { AdapterError } from '../types.js';

/**
 * Temporary credentials of one operation. They exist only in memory and go only to the Terraform child process and
 * to the SDK clients of that operation (TERRAFORM_EXECUTION section 12). Never logged, never written to a file.
 */
export type AssumedCredentials = {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  expiration: Date | undefined;
};

/** Session length of the provisioner role. The apply timeout (1,200 s) is below it. */
export const ASSUME_DURATION_SECONDS = 3600;

const OPERATION_ID = /^[A-Za-z0-9-]{1,40}$/;

/**
 * Assumes `roleArn` with the base credentials of the worker. The session name is `cloudforge-<operationId>`, and the
 * session carries the org and environment tags (`sts:TagSession` in the bootstrap trust policy).
 */
export async function assumeProvisionerRole(input: {
  sts: STSClient;
  roleArn: string;
  operationId: string;
  organizationId: string;
  environmentId: string;
}): Promise<AssumedCredentials> {
  if (!OPERATION_ID.test(input.operationId))
    throw new AdapterError('TARGET_GUARD_BLOCKED', 'operation id is not valid');
  const out = await input.sts.send(
    new AssumeRoleCommand({
      RoleArn: input.roleArn,
      RoleSessionName: `cloudforge-${input.operationId}`,
      DurationSeconds: ASSUME_DURATION_SECONDS,
      Tags: [
        { Key: 'cloudforge.org', Value: input.organizationId },
        { Key: 'cloudforge.env', Value: input.environmentId },
      ],
    }),
  );
  const c = out.Credentials;
  if (c?.AccessKeyId === undefined || c.SecretAccessKey === undefined || c.SessionToken === undefined) {
    throw new AdapterError('TARGET_GUARD_BLOCKED', 'AssumeRole returned no credentials');
  }
  return {
    accessKeyId: c.AccessKeyId,
    secretAccessKey: c.SecretAccessKey,
    sessionToken: c.SessionToken,
    expiration: c.Expiration,
  };
}
