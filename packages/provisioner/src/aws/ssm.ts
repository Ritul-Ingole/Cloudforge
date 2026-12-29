import { AddTagsToResourceCommand, DeleteParametersCommand, PutParameterCommand } from '@aws-sdk/client-ssm';
import type { SSMClient } from '@aws-sdk/client-ssm';
import { ssmParameterName } from './ssm-names.js';

/**
 * SSM SecureString parameters for the secrets of one environment (AWS_ARCHITECTURE section 5, CF-084). Values are
 * written with the AWS-managed key. The generated configuration gets only the parameter ARNs.
 *
 * Tags are added after the write (`AddTagsToResource`), because `PutParameter` does not accept tags together with
 * `Overwrite`. The parameter ARN is returned so the caller can build the configuration.
 */

export const MANAGED_TAG = 'cloudforge.managed';

export async function writeSecrets(input: {
  ssm: SSMClient;
  region: string;
  accountId: string;
  environmentId: string;
  values: Record<string, string>;
  tags: Record<string, string>;
}): Promise<Record<string, string>> {
  const arns: Record<string, string> = {};
  for (const secretKey of Object.keys(input.values).sort()) {
    const name = ssmParameterName(input.environmentId, secretKey);
    await input.ssm.send(
      new PutParameterCommand({
        Name: name,
        Value: input.values[secretKey] ?? '',
        Type: 'SecureString',
        Overwrite: true,
      }),
    );
    await input.ssm.send(
      new AddTagsToResourceCommand({
        ResourceType: 'Parameter',
        ResourceId: name,
        Tags: Object.entries({ ...input.tags, [MANAGED_TAG]: 'true' })
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([Key, Value]) => ({ Key, Value })),
      }),
    );
    arns[secretKey] = `arn:aws:ssm:${input.region}:${input.accountId}:parameter${name}`;
  }
  return arns;
}

/** Deletes the parameters of an environment. `DeleteParameters` takes at most 10 names per call. */
export async function deleteSecrets(input: {
  ssm: SSMClient;
  environmentId: string;
  secretKeys: string[];
}): Promise<void> {
  const names = input.secretKeys.map((key) => ssmParameterName(input.environmentId, key));
  for (let i = 0; i < names.length; i += 10) {
    await input.ssm.send(new DeleteParametersCommand({ Names: names.slice(i, i + 10) }));
  }
}
