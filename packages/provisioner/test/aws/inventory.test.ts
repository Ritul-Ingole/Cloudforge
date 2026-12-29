import { describe, expect, it } from 'vitest';
import {
  EXIT,
  READ_ONLY_COMMANDS,
  checklistText,
  exitCodeOf,
  formatReport,
  inventoryRegion,
  type InventoryEnvironment,
  type RegionReport,
} from '../../src/aws/inventory.js';

/**
 * CF-085: the inventory. Every AWS client is a fake whose `send` answers by command class name and records each name it
 * receives, so no test touches AWS and the read-only rule is checked on what was actually sent.
 */

const ACCT = '123456789012';
const REG = 'ap-south-1';
const NOW = new Date('2030-06-01T00:00:00Z');
const ENV_LIVE = '0193f6a2-0000-7000-8000-0000000000e1';
const ENV_OLD = '0193f6a2-0000-7000-8000-0000000000e2';
const SG_ENV = `arn:aws:ec2:${REG}:${ACCT}:security-group/sg-0aaa`;
const SG_BOOT = `arn:aws:ec2:${REG}:${ACCT}:security-group/sg-0bbb`;
const SERVICE = `arn:aws:ecs:${REG}:${ACCT}:service/cloudforge-sandbox/cf-notes-1`;

type Handler = unknown;

/** One fake client for every service. Unknown commands throw, so an unexpected call fails the test. */
function fake(handlers: Record<string, Handler>) {
  const sent: string[] = [];
  const inputs: Record<string, unknown>[] = [];
  const send = (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
    const name = cmd.constructor.name;
    sent.push(name);
    inputs.push(cmd.input);
    if (!(name in handlers)) return Promise.reject(new Error(`unexpected ${name}`));
    const h = handlers[name];
    if (h instanceof Error) return Promise.reject(h);
    if (typeof h === 'function')
      return Promise.resolve((h as (i: Record<string, unknown>) => unknown)(cmd.input));
    return Promise.resolve(h);
  };
  const client = { send } as unknown;
  const clients = { tagging: client, ec2: client, ecs: client, logs: client, ssm: client } as never;
  return { clients, sent, inputs };
}

const denied = (): Error =>
  Object.assign(new Error('not authorized to perform'), { name: 'AccessDeniedException' });

const noClusterOk = { clusters: [], failures: [{ arn: 'x', reason: 'MISSING' }] };

function run(
  handlers: Record<string, Handler>,
  environments: InventoryEnvironment[] = [],
): Promise<RegionReport> & { sent: string[]; inputs: Record<string, unknown>[] } {
  const f = fake(handlers);
  const promise = inventoryRegion({
    clients: f.clients,
    region: REG,
    environments,
    now: NOW,
  });
  return Object.assign(promise, { sent: f.sent, inputs: f.inputs });
}

const tagged = (arns: { arn: string; env?: string; component?: string }[]) => ({
  ResourceTagMappingList: arns.map((a) => ({
    ResourceARN: a.arn,
    Tags: [
      { Key: 'cloudforge.managed', Value: 'true' },
      ...(a.env === undefined ? [] : [{ Key: 'cloudforge.env', Value: a.env }]),
      ...(a.component === undefined ? [] : [{ Key: 'cloudforge.component', Value: a.component }]),
    ],
  })),
});

// Every group the test names exists. Groups not named by the test are reported absent.
const sgOk = (groupId: string) => (input: Record<string, unknown>) => ({
  SecurityGroups: (input.GroupIds as string[])
    .filter((id) => id === groupId || id === 'sg-0bbb')
    .map((id) => ({ GroupId: id })),
});

const ruleList = (rules: Record<string, unknown>[]) => ({ SecurityGroupRules: rules });

describe('CF-085 exit codes', () => {
  it('clean: only bootstrap resources, no cluster, no finding (exit 0)', async () => {
    const report = await run({
      GetResourcesCommand: tagged([{ arn: SG_BOOT, component: 'bootstrap' }]),
      DescribeSecurityGroupsCommand: sgOk('sg-0bbb'),
      DescribeSecurityGroupRulesCommand: ruleList([
        {
          SecurityGroupRuleId: 'sgr-b1',
          IsEgress: false,
          CidrIpv4: '10.0.0.0/16',
          Tags: [{ Key: 'x', Value: 'y' }],
        },
      ]),
      DescribeClustersCommand: noClusterOk,
    });
    expect(report.failures).toEqual([]);
    expect(report.resources).toEqual([]);
    expect(report.bootstrap.map((b) => b.type)).toEqual(['aws_security_group']);
    // An untagged rule in a bootstrap group is shown, never a finding.
    expect(report.bootstrapUntaggedRules.map((r) => r.ruleId)).toEqual(['sgr-b1']);
    expect(report.cluster).toEqual({ name: 'cloudforge-sandbox', exists: false });
    expect(exitCodeOf([report])).toBe(EXIT.clean);
  });

  it('a running, unexpired preview is a finding (exit 3) and its status is shown', async () => {
    const report = await run(
      {
        GetResourcesCommand: tagged([{ arn: SERVICE, env: ENV_LIVE }]),
        DescribeServicesCommand: { services: [{ status: 'ACTIVE' }] },
        DescribeClustersCommand: noClusterOk,
      },
      [
        {
          id: ENV_LIVE,
          status: 'ready',
          expiresAt: new Date('2030-06-02'),
          createdAt: new Date('2030-05-31'),
        },
      ],
    );
    expect(report.resources).toEqual([
      expect.objectContaining({ type: 'aws_ecs_service', status: 'ACTIVE', environmentId: ENV_LIVE }),
    ]);
    expect(report.environments[0]).toMatchObject({ dbStatus: 'ready', expired: false, resourceCount: 1 });
    expect(exitCodeOf([report])).toBe(EXIT.findings);
  });

  it('an expired environment is a finding even with no resources left (exit 3)', async () => {
    const report = await run({ GetResourcesCommand: tagged([]), DescribeClustersCommand: noClusterOk }, [
      { id: ENV_OLD, status: 'ready', expiresAt: new Date('2030-05-01'), createdAt: new Date('2030-04-01') },
    ]);
    expect(report.environments).toEqual([
      expect.objectContaining({ environmentId: ENV_OLD, dbStatus: 'ready', expired: true, resourceCount: 0 }),
    ]);
    expect(exitCodeOf([report])).toBe(EXIT.findings);
  });

  it('a deleted environment with resources left is an orphan (exit 3)', async () => {
    const report = await run(
      {
        GetResourcesCommand: tagged([{ arn: SERVICE, env: ENV_OLD }]),
        DescribeServicesCommand: { services: [{ status: 'DRAINING' }] },
        DescribeClustersCommand: noClusterOk,
      },
      [
        {
          id: ENV_OLD,
          status: 'deleted',
          expiresAt: new Date('2030-05-01'),
          createdAt: new Date('2030-04-01'),
        },
      ],
    );
    expect(report.orphans).toHaveLength(1);
    expect(report.resources[0]?.status).toBe('DRAINING');
    expect(exitCodeOf([report])).toBe(EXIT.findings);
  });

  it('a deleted resource that the tag search still returns is not counted (clean)', async () => {
    const report = await run({
      GetResourcesCommand: tagged([{ arn: SERVICE, env: ENV_OLD }]),
      DescribeServicesCommand: { services: [{ status: 'INACTIVE' }] },
      DescribeClustersCommand: noClusterOk,
    });
    expect(report.resources).toEqual([]);
    expect(exitCodeOf([report])).toBe(EXIT.clean);
  });
});

describe('CF-085 rules and tasks', () => {
  it('an untagged rule in a managed (non-bootstrap) group is a finding', async () => {
    const report = await run(
      {
        GetResourcesCommand: tagged([{ arn: SG_ENV, env: ENV_LIVE }]),
        DescribeSecurityGroupsCommand: sgOk('sg-0aaa'),
        DescribeSecurityGroupRulesCommand: ruleList([
          { SecurityGroupRuleId: 'sgr-u1', GroupId: 'sg-0aaa', IsEgress: false, CidrIpv4: '203.0.113.4/32' },
        ]),
        DescribeClustersCommand: noClusterOk,
      },
      [
        {
          id: ENV_LIVE,
          status: 'ready',
          expiresAt: new Date('2030-06-02'),
          createdAt: new Date('2030-05-31'),
        },
      ],
    );
    expect(report.untaggedRules).toEqual([
      { groupId: 'sg-0aaa', ruleId: 'sgr-u1', direction: 'ingress', cidr: '203.0.113.4/32' },
    ]);
    expect(exitCodeOf([report])).toBe(EXIT.findings);
  });

  it('a running task in the sandbox cluster is a finding, tagged or not', async () => {
    const task = `arn:aws:ecs:${REG}:${ACCT}:task/cloudforge-sandbox/abc`;
    const report = await run({
      GetResourcesCommand: tagged([]),
      DescribeClustersCommand: {
        clusters: [{ clusterName: 'cloudforge-sandbox', status: 'ACTIVE' }],
        failures: [],
      },
      ListTasksCommand: { taskArns: [task] },
      DescribeTasksCommand: { tasks: [{ taskArn: task, lastStatus: 'RUNNING', tags: [] }] },
    });
    expect(report.runningTasks).toEqual([{ taskArn: task, lastStatus: 'RUNNING', tagged: false }]);
    expect(exitCodeOf([report])).toBe(EXIT.findings);
  });

  it('a cluster that does not exist yet is not an error and has no tasks', async () => {
    const report = await run({
      GetResourcesCommand: tagged([]),
      DescribeClustersCommand: noClusterOk,
    });
    expect(report.failures).toEqual([]);
    expect(report.cluster.exists).toBe(false);
    expect(report.runningTasks).toEqual([]);
    expect(report.cluster.name).toBe('cloudforge-sandbox');
  });
});

describe('CF-085 never reports clean when a query failed', () => {
  it('a denied tag search is a failure (exit 4), even when nothing else is found', async () => {
    const report = await run({
      GetResourcesCommand: denied(),
      DescribeClustersCommand: noClusterOk,
    });
    expect(report.failures.map((f) => f.query)).toEqual(['tag:GetResources']);
    expect(report.failures[0]?.error).toContain('AccessDenied');
    expect(exitCodeOf([report])).toBe(EXIT.unknown);
    expect(formatReport([report], ACCT)).not.toContain('Result: clean');
  });

  it('a denied describe of one resource is a failure (exit 4), not an absent resource', async () => {
    const report = await run({
      GetResourcesCommand: tagged([{ arn: SERVICE, env: ENV_LIVE }]),
      DescribeServicesCommand: denied(),
      DescribeClustersCommand: noClusterOk,
    });
    expect(report.failures.map((f) => f.query)).toEqual([`describe ${SERVICE}`]);
    expect(exitCodeOf([report])).toBe(EXIT.unknown);
  });

  it('a failed ListTasks is a failure (exit 4)', async () => {
    const report = await run({
      GetResourcesCommand: tagged([]),
      DescribeClustersCommand: {
        clusters: [{ clusterName: 'cloudforge-sandbox', status: 'ACTIVE' }],
        failures: [],
      },
      ListTasksCommand: denied(),
    });
    expect(report.failures.map((f) => f.query)).toEqual(['ecs:ListTasks']);
    expect(exitCodeOf([report])).toBe(EXIT.unknown);
  });

  it('a failure outranks a finding: the result is unknown, exit 4', async () => {
    const report = await run({
      GetResourcesCommand: tagged([{ arn: SERVICE, env: ENV_LIVE }]),
      DescribeServicesCommand: { services: [{ status: 'ACTIVE' }] },
      DescribeClustersCommand: denied(),
    });
    expect(report.resources).toHaveLength(1);
    expect(exitCodeOf([report])).toBe(EXIT.unknown);
  });
});

describe('CF-085 read-only', () => {
  it('every call of a full sweep is a read, and none is a write', async () => {
    const task = `arn:aws:ecs:${REG}:${ACCT}:task/cloudforge-sandbox/abc`;
    const ssm = `arn:aws:ssm:${REG}:${ACCT}:parameter/cloudforge/${ENV_LIVE}/conn-api-DATABASE_URL`;
    const f = fake({
      GetResourcesCommand: tagged([
        { arn: SG_ENV, env: ENV_LIVE },
        { arn: SERVICE, env: ENV_LIVE },
        { arn: ssm, env: ENV_LIVE },
      ]),
      DescribeSecurityGroupsCommand: sgOk('sg-0aaa'),
      DescribeSecurityGroupRulesCommand: ruleList([]),
      DescribeServicesCommand: { services: [{ status: 'ACTIVE' }] },
      GetParametersCommand: { Parameters: [{ Name: 'x' }] },
      DescribeClustersCommand: {
        clusters: [{ clusterName: 'cloudforge-sandbox', status: 'ACTIVE' }],
        failures: [],
      },
      ListTasksCommand: { taskArns: [task] },
      DescribeTasksCommand: { tasks: [{ taskArn: task, lastStatus: 'RUNNING', tags: [] }] },
    });
    await inventoryRegion({
      clients: f.clients,
      region: REG,
      environments: [
        { id: ENV_LIVE, status: 'ready', expiresAt: new Date('2030-06-02'), createdAt: new Date() },
      ],
      now: NOW,
    });
    expect(f.sent.length).toBeGreaterThan(0);
    for (const name of f.sent) expect(READ_ONLY_COMMANDS.has(name), name).toBe(true);
    for (const name of f.sent) {
      expect(name, name).not.toMatch(
        /^(Put|Delete|Create|Update|Tag|Untag|Register|Deregister|Authorize|Revoke|Run|Start|Stop|Add|Remove)/,
      );
    }
  });

  it('SSM parameters are read without decryption, and their values never reach the report', async () => {
    const ssm = `arn:aws:ssm:${REG}:${ACCT}:parameter/cloudforge/${ENV_LIVE}/conn-api-DATABASE_URL`;
    const f = fake({
      GetResourcesCommand: tagged([{ arn: ssm, env: ENV_LIVE }]),
      GetParametersCommand: { Parameters: [{ Name: '/cloudforge/x', Value: 'postgres://secret' }] },
      DescribeClustersCommand: noClusterOk,
    });
    const report = await inventoryRegion({ clients: f.clients, region: REG, environments: [], now: NOW });
    const get = f.inputs.find((i) => 'Names' in i);
    expect(get).toBeDefined();
    expect(get?.WithDecryption).toBeUndefined();
    expect(formatReport([report], ACCT)).not.toContain('postgres://secret');
  });
});

describe('CF-085 output', () => {
  it('the result line says clean only for exit 0, and lists the reasons otherwise', async () => {
    const live = await run({
      GetResourcesCommand: tagged([{ arn: SERVICE, env: ENV_LIVE }]),
      DescribeServicesCommand: { services: [{ status: 'ACTIVE' }] },
      DescribeClustersCommand: noClusterOk,
    });
    const text = formatReport([live], ACCT);
    expect(text).toContain('Result: NOT clean');
    expect(text).toContain('1 resource(s) outside bootstrap');
    expect(text).toContain('Exit 3');
  });

  it('pagination: every page of the tag search is read', async () => {
    const f = fake({
      GetResourcesCommand: (input: Record<string, unknown>) =>
        input.PaginationToken === undefined
          ? { ...tagged([{ arn: SG_BOOT, component: 'bootstrap' }]), PaginationToken: 'next' }
          : tagged([{ arn: SG_ENV, env: ENV_LIVE }]),
      DescribeSecurityGroupsCommand: sgOk('sg-0aaa'),
      DescribeSecurityGroupRulesCommand: ruleList([]),
      DescribeClustersCommand: noClusterOk,
    });
    const report = await inventoryRegion({ clients: f.clients, region: REG, environments: [], now: NOW });
    expect(report.bootstrap).toHaveLength(1);
    expect(report.resources.map((r) => r.arn)).toEqual([SG_ENV]);
  });
});

describe('CF-085 checklist', () => {
  it('prints COST_MODEL section 8 with the sandbox names filled in', () => {
    const text = checklistText({ profile: 'owner', region: REG });
    expect(text).toContain('aws ecs list-tasks --cluster cloudforge-sandbox');
    expect(text).toContain('--profile owner --region ap-south-1');
    expect(text).toContain('pnpm aws:inventory --profile owner');
  });
});
