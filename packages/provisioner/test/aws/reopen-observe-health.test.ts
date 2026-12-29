import {
  DescribeNetworkInterfacesCommand,
  DescribeSecurityGroupRulesCommand,
  DescribeSecurityGroupsCommand,
} from '@aws-sdk/client-ec2';
import { DescribeServicesCommand, DescribeTasksCommand, ListTasksCommand } from '@aws-sdk/client-ecs';
import { GetResourcesCommand } from '@aws-sdk/client-resource-groups-tagging-api';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { awsCandidate, AWS_ACCOUNT, AWS_ENV } from './helpers.js';
import { ec2, ecs, resetAllMocks, stubSts, tagging, targetOf, ctxOf } from './adapter-harness.js';
import { adapterFor, makeFixture, okRun, type Fixture, fakeClock } from './reopen-helpers.js';

/**
 * CF-084 reopen items 1 and 2.
 * 1. observe returns the IR address of each resource, and the public endpoints of public components.
 * 2. verifyHealth waits for the public IP inside the health timeout, and stops at the timeout.
 */

const SG = `arn:aws:ec2:ap-south-1:${AWS_ACCOUNT}:security-group/sg-0123456789abcdef0`;
let fx: Fixture;

beforeEach(async () => {
  resetAllMocks();
  stubSts();
  fx = await makeFixture();
});

describe('CF-084 reopen 1: observe addresses and endpoints', () => {
  it('observe returns the IR address of the security group it confirms', async () => {
    tagging.on(GetResourcesCommand).resolves({
      ResourceTagMappingList: [{ ResourceARN: SG, Tags: [{ Key: 'cloudforge.env', Value: AWS_ENV }] }],
    });
    ec2.on(DescribeNetworkInterfacesCommand).resolves({ NetworkInterfaces: [] });
    ec2.on(DescribeSecurityGroupsCommand).resolves({ SecurityGroups: [{ GroupId: 'sg-0123456789abcdef0' }] });
    const candidate = awsCandidate();
    const adapter = adapterFor(fx, { run: okRun() });
    const out = await adapter.observe(
      { target: targetOf(), mode: 'environment', environmentId: AWS_ENV, expected: candidate.ir.resources },
      ctxOf(fx.dataDir),
    );
    const sg = out.resources.find((r) => r.providerId === SG);
    expect(sg?.address).toBe('module.env.aws_security_group.this');
  });

  it('observe returns the public endpoint of each public component once the task has a public IP', async () => {
    const service = `arn:aws:ecs:ap-south-1:${AWS_ACCOUNT}:service/cloudforge-sandbox/cf-notes-preview-2f1db5`;
    const rule = `arn:aws:ec2:ap-south-1:${AWS_ACCOUNT}:security-group-rule/sgr-0123456789abcdef0`;
    tagging.on(GetResourcesCommand).resolves({
      ResourceTagMappingList: [
        { ResourceARN: service, Tags: [{ Key: 'cloudforge.env', Value: AWS_ENV }] },
        {
          ResourceARN: rule,
          Tags: [
            { Key: 'cloudforge.env', Value: AWS_ENV },
            { Key: 'cloudforge.component', Value: 'web' },
          ],
        },
      ],
    });
    ecs.on(DescribeServicesCommand).resolves({ services: [{ status: 'ACTIVE' }] });
    ec2.on(DescribeSecurityGroupRulesCommand).resolves({
      SecurityGroupRules: [{ IsEgress: false, CidrIpv4: '203.0.113.4/32', FromPort: 3000 }],
    });
    ecs.on(ListTasksCommand).resolves({ taskArns: ['arn:aws:ecs:ap-south-1:1:task/c/t1'] });
    ecs.on(DescribeTasksCommand).resolves({
      tasks: [{ attachments: [{ details: [{ name: 'networkInterfaceId', value: 'eni-1' }] }] }],
    });
    ec2
      .on(DescribeNetworkInterfacesCommand)
      .resolves({ NetworkInterfaces: [{ Association: { PublicIp: '203.0.113.9' } }] });
    const adapter = adapterFor(fx, { run: okRun() });
    const out = await adapter.observe(
      {
        target: targetOf(),
        mode: 'environment',
        environmentId: AWS_ENV,
        expected: awsCandidate().ir.resources,
      },
      ctxOf(fx.dataDir),
    );
    expect(out.endpoints).toEqual([{ component: 'web', url: 'http://203.0.113.9:3000', protocol: 'http' }]);
    expect(out.resources.find((r) => r.providerId === rule)?.address).toBe(
      'module.env.aws_vpc_security_group_ingress_rule.public["web|203.0.113.4/32"]',
    );
  });

  it('the tag filter for an environment still uses the env tag only', async () => {
    tagging.on(GetResourcesCommand).resolves({ ResourceTagMappingList: [] });
    const adapter = adapterFor(fx, { run: okRun() });
    await adapter.observe(
      { target: targetOf(), mode: 'environment', environmentId: AWS_ENV, expected: [] },
      ctxOf(fx.dataDir),
    );
    const call = tagging.commandCalls(GetResourcesCommand)[0]?.args[0].input;
    expect(call?.TagFilters).toEqual([{ Key: 'cloudforge.env', Values: [AWS_ENV] }]);
  });
});

describe('CF-084 reopen 2: verifyHealth waits for the public IP inside the timeout', () => {
  it('a task that gets its public IP after two polls is checked and is healthy', async () => {
    const clock = fakeClock(0);
    ecs
      .on(ListTasksCommand)
      .resolvesOnce({ taskArns: [] })
      .resolvesOnce({ taskArns: [] })
      .resolves({ taskArns: ['arn:aws:ecs:ap-south-1:1:task/c/t1'] });
    ecs.on(DescribeTasksCommand).resolves({
      tasks: [{ attachments: [{ details: [{ name: 'networkInterfaceId', value: 'eni-1' }] }] }],
    });
    ec2
      .on(DescribeNetworkInterfacesCommand)
      .resolves({ NetworkInterfaces: [{ Association: { PublicIp: '203.0.113.9' } }] });
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response(null, { status: 200 }))),
    );
    try {
      const adapter = adapterFor(fx, { run: okRun(), clock });
      const out = await adapter.verifyHealth(
        {
          target: targetOf(),
          candidate: awsCandidate(),
          endpoints: [{ component: 'web', url: 'http://x:3000/', protocol: 'http' }],
          timeoutSeconds: 300,
        },
        ctxOf(fx.dataDir),
      );
      expect(out.healthy).toBe(true);
      expect(ecs.commandCalls(ListTasksCommand).length).toBeGreaterThanOrEqual(3);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('no public IP inside the timeout ends the check unhealthy, after the timeout has passed', async () => {
    const clock = fakeClock(0);
    ecs.on(ListTasksCommand).resolves({ taskArns: [] });
    const adapter = adapterFor(fx, { run: okRun(), clock });
    const out = await adapter.verifyHealth(
      {
        target: targetOf(),
        candidate: awsCandidate(),
        endpoints: [{ component: 'web', url: 'http://x:3000/', protocol: 'http' }],
        timeoutSeconds: 300,
      },
      ctxOf(fx.dataDir),
    );
    expect(out.healthy).toBe(false);
    expect(out.checks[0]?.error).toBe('no public IP yet');
    expect(clock.now()).toBeGreaterThanOrEqual(300_000);
  });
});

describe('CF-084 reopen 8: verifyHealth checks the candidate, not the endpoints it is given', () => {
  const ENDPOINTS_BEFORE_IP: never[] = [];

  it('the IP appears after several polls and the app answers 500: the check is unhealthy', async () => {
    const clock = fakeClock(0);
    ecs
      .on(ListTasksCommand)
      .resolvesOnce({ taskArns: [] })
      .resolvesOnce({ taskArns: [] })
      .resolvesOnce({ taskArns: [] })
      .resolves({ taskArns: ['arn:aws:ecs:ap-south-1:1:task/c/t1'] });
    ecs.on(DescribeTasksCommand).resolves({
      tasks: [{ attachments: [{ details: [{ name: 'networkInterfaceId', value: 'eni-1' }] }] }],
    });
    ec2
      .on(DescribeNetworkInterfacesCommand)
      .resolves({ NetworkInterfaces: [{ Association: { PublicIp: '203.0.113.9' } }] });
    const fetchMock = vi.fn<(url: string) => Promise<Response>>(() =>
      Promise.resolve(new Response(null, { status: 500 })),
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      const adapter = adapterFor(fx, { run: okRun(), clock });
      const out = await adapter.verifyHealth(
        {
          target: targetOf(),
          candidate: awsCandidate(),
          endpoints: ENDPOINTS_BEFORE_IP,
          timeoutSeconds: 300,
        },
        ctxOf(fx.dataDir),
      );
      expect(out.healthy).toBe(false);
      expect(out.checks).toEqual([
        expect.objectContaining({ component: 'web', ok: false, lastStatus: 500, error: 'HTTP 500' }),
      ]);
      expect(fetchMock.mock.calls[0]?.[0]).toBe('http://203.0.113.9:3000/');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('no public IP and no endpoints: the public component is reported failed, never healthy', async () => {
    const clock = fakeClock(0);
    ecs.on(ListTasksCommand).resolves({ taskArns: [] });
    const adapter = adapterFor(fx, { run: okRun(), clock });
    const out = await adapter.verifyHealth(
      { target: targetOf(), candidate: awsCandidate(), endpoints: ENDPOINTS_BEFORE_IP, timeoutSeconds: 300 },
      ctxOf(fx.dataDir),
    );
    expect(out.healthy).toBe(false);
    expect(out.checks).toEqual([
      expect.objectContaining({ component: 'web', ok: false, error: 'no public IP yet' }),
    ]);
  });
});
