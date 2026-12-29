import { DescribeTaskDefinitionCommand, DescribeServicesCommand } from '@aws-sdk/client-ecs';
import { DescribeSecurityGroupsCommand } from '@aws-sdk/client-ec2';
import { GetResourcesCommand } from '@aws-sdk/client-resource-groups-tagging-api';
import { describe, expect, it, vi } from 'vitest';
import { verifyAbsent, observeTagged } from '../../src/aws/tag-inventory.js';
import type { AwsClients } from '../../src/aws/clients.js';
import { ec2, ecs, ENV_ID, resetAllMocks, ssm, tagging } from './adapter-harness.js';
import { createAwsClients } from '../../src/index.js';

const SG = 'arn:aws:ec2:ap-south-1:123456789012:security-group/sg-0123456789abcdef0';
const TASK = 'arn:aws:ecs:ap-south-1:123456789012:task-definition/cf-notes-preview-2f1db5:4';
const SERVICE = 'arn:aws:ecs:ap-south-1:123456789012:service/cloudforge-sandbox/cf-notes-preview-2f1db5';
// A KMS key has no describe call in this module, so it must count as present.
const KMS_KEY = 'arn:aws:kms:ap-south-1:123456789012:key/0123456789abcdef';

function clients(): AwsClients {
  return createAwsClients(
    { accessKeyId: 'a', secretAccessKey: 'b', sessionToken: 'c', expiration: undefined },
    'ap-south-1',
  );
}

function listed(arns: string[]): void {
  tagging.on(GetResourcesCommand).resolves({
    ResourceTagMappingList: arns.map((ResourceARN) => ({
      ResourceARN,
      Tags: [{ Key: 'cloudforge.env', Value: ENV_ID }],
    })),
  });
}

const notFound = (): Error => Object.assign(new Error('not found'), { name: 'InvalidGroup.NotFound' });

describe('destroy verification and inventory (CF-084 owner rule 1)', () => {
  it('T-SEC-13 a tag-API result is counted only when its describe call confirms it active; deleted and INACTIVE ones pass', async () => {
    resetAllMocks();
    listed([SG, TASK, SERVICE]);
    ec2.on(DescribeSecurityGroupsCommand).rejects(notFound());
    ecs.on(DescribeTaskDefinitionCommand).resolves({ taskDefinition: { status: 'INACTIVE' } });
    ecs.on(DescribeServicesCommand).resolves({ services: [{ status: 'INACTIVE' }] });
    const sleep = vi.fn(() => Promise.resolve());
    await verifyAbsent({ clients: clients(), environmentId: ENV_ID, retries: 5, delayMs: 10_000, sleep });
    expect(sleep).not.toHaveBeenCalled();
  });

  it('T-SEC-13 a tag-API result that the describe call still shows active fails the destroy with TF_STATE_MISMATCH', async () => {
    resetAllMocks();
    listed([SG]);
    ec2.on(DescribeSecurityGroupsCommand).resolves({ SecurityGroups: [{ GroupId: 'sg-0123456789abcdef0' }] });
    const sleep = vi.fn(() => Promise.resolve());
    await expect(
      verifyAbsent({ clients: clients(), environmentId: ENV_ID, retries: 2, delayMs: 10_000, sleep }),
    ).rejects.toMatchObject({ code: 'TF_STATE_MISMATCH' });
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it('T-SEC-13 a resource type with no describe call in this module is counted as present (fail closed)', async () => {
    resetAllMocks();
    listed([KMS_KEY]);
    await expect(
      verifyAbsent({
        clients: clients(),
        environmentId: ENV_ID,
        retries: 0,
        delayMs: 0,
        sleep: () => Promise.resolve(),
      }),
    ).rejects.toMatchObject({ code: 'TF_STATE_MISMATCH' });
  });

  it('T-SEC-13 an SSM parameter that GetParameters does not return is absent', async () => {
    resetAllMocks();
    listed(['arn:aws:ssm:ap-south-1:123456789012:parameter/cloudforge/x/env/DB']);
    ssm.on((await import('@aws-sdk/client-ssm')).GetParametersCommand).resolves({ Parameters: [] });
    await verifyAbsent({
      clients: clients(),
      environmentId: ENV_ID,
      retries: 0,
      delayMs: 0,
      sleep: () => Promise.resolve(),
    });
  });

  it('T-SEC-13 observe reports only the resources whose describe call confirms them', async () => {
    resetAllMocks();
    listed([SG, TASK]);
    ec2.on(DescribeSecurityGroupsCommand).resolves({ SecurityGroups: [{ GroupId: 'sg-0123456789abcdef0' }] });
    ecs.on(DescribeTaskDefinitionCommand).resolves({ taskDefinition: { status: 'INACTIVE' } });
    const found = await observeTagged({
      clients: clients(),
      filters: { 'cloudforge.env': ENV_ID },
      expected: [],
    });
    expect(found.map((r) => r.providerId)).toEqual([SG]);
  });
});
