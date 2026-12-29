import { DescribeSecurityGroupRulesCommand, EC2Client } from '@aws-sdk/client-ec2';
import type { SecurityGroupRule } from '@aws-sdk/client-ec2';
import {
  DescribeClustersCommand,
  DescribeTasksCommand,
  ECSClient,
  ListTasksCommand,
} from '@aws-sdk/client-ecs';
import { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import { ResourceGroupsTaggingAPIClient } from '@aws-sdk/client-resource-groups-tagging-api';
import { SSMClient } from '@aws-sdk/client-ssm';
import { STSClient, GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { describeResource, listTagged } from './tag-inventory.js';
import type { Clients } from './tag-inventory.js';

/**
 * The inventory of an AWS account for CF-085 (`pnpm aws:inventory`). It reads only: tags, describe and list calls.
 * It never writes. Every query runs under the identity of the caller's profile (the default credential chain), not
 * under the provisioner role.
 *
 * Result classes:
 * - bootstrap resources (`cloudforge.component=bootstrap`) are shown in their own section and never change the exit code;
 * - every other confirmed resource, untagged rule in a managed group, running task in the sandbox cluster, and expired
 *   environment is a finding (exit 3);
 * - any failed or denied query makes the result unknown (exit 4), so the run is never reported clean.
 */

/** The ECS cluster the sandbox uses (AWS_ARCHITECTURE section 3). A cluster that does not exist is not an error. */
export const SANDBOX_CLUSTER = 'cloudforge-sandbox';
export const BOOTSTRAP_COMPONENT = 'bootstrap';
const MANAGED_TAG = 'cloudforge.managed';

/** Every AWS call the inventory may make. The test asserts that a run sends nothing else. */
export const READ_ONLY_COMMANDS: ReadonlySet<string> = new Set([
  'GetCallerIdentityCommand',
  'GetResourcesCommand',
  'DescribeServicesCommand',
  'DescribeTaskDefinitionCommand',
  'DescribeTasksCommand',
  'DescribeClustersCommand',
  'ListTasksCommand',
  'DescribeSecurityGroupsCommand',
  'DescribeSecurityGroupRulesCommand',
  'DescribeLogGroupsCommand',
  'GetParametersCommand',
]);

export const EXIT = { clean: 0, usage: 2, findings: 3, unknown: 4 } as const;
export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

/** A CloudForge environment row, read from the database (`SELECT` only). */
export type InventoryEnvironment = { id: string; status: string; expiresAt: Date; createdAt: Date };

export type FoundResource = {
  arn: string;
  /** The AWS type the IR uses, or `service:kind` when the IR has no type for it. */
  type: string;
  /** The service's own status word, for display (ACTIVE, present, RUNNING, ...). */
  status: string;
  /** The environment tag, or null for resources without one (bootstrap). */
  environmentId: string | null;
};

export type RuleFinding = {
  groupId: string;
  ruleId: string;
  direction: 'ingress' | 'egress';
  cidr: string | null;
};

export type TaskFinding = { taskArn: string; lastStatus: string; tagged: boolean };

export type EnvironmentSummary = {
  environmentId: string;
  /** The database status, or null when the database has no such environment. */
  dbStatus: string | null;
  expired: boolean;
  resourceCount: number;
  types: string[];
  /** Creation time of the environment in the database, ISO 8601, or null when it is unknown. */
  oldestCreated: string | null;
};

export type QueryFailure = { query: string; error: string };

export type RegionReport = {
  region: string;
  cluster: { name: string; exists: boolean };
  /** Confirmed bootstrap resources. Shown only, never a finding. */
  bootstrap: FoundResource[];
  /** Untagged rules inside bootstrap groups. Shown only, never a finding. */
  bootstrapUntaggedRules: RuleFinding[];
  /** Confirmed resources that are not bootstrap. Each one is a finding. */
  resources: FoundResource[];
  environments: EnvironmentSummary[];
  /** Non-bootstrap resources whose environment is unknown to the database or already deleted. */
  orphans: FoundResource[];
  /** Rules in managed (non-bootstrap) groups without the `cloudforge.managed` tag. */
  untaggedRules: RuleFinding[];
  runningTasks: TaskFinding[];
  failures: QueryFailure[];
};

/** Reasons a report is not clean, in words. Empty when the report has no findings. */
export function findingsOf(report: RegionReport): string[] {
  const out: string[] = [];
  if (report.resources.length > 0) {
    out.push(`${String(report.resources.length)} resource(s) outside bootstrap`);
  }
  const expired = report.environments.filter((e) => e.expired).length;
  if (expired > 0) out.push(`${String(expired)} expired environment(s)`);
  if (report.untaggedRules.length > 0) {
    out.push(`${String(report.untaggedRules.length)} untagged rule(s) in managed groups`);
  }
  if (report.runningTasks.length > 0) {
    out.push(`${String(report.runningTasks.length)} running task(s) in ${report.cluster.name}`);
  }
  return out;
}

/**
 * The exit code for a set of regions: 4 when any query failed (the result is unknown), else 3 when any region has a
 * finding, else 0.
 */
export function exitCodeOf(
  reports: readonly RegionReport[],
): typeof EXIT.clean | typeof EXIT.findings | typeof EXIT.unknown {
  if (reports.some((r) => r.failures.length > 0)) return EXIT.unknown;
  if (reports.some((r) => findingsOf(r).length > 0)) return EXIT.findings;
  return EXIT.clean;
}

/** The environment rows the inventory needs, from raw database rows. Only SELECT results are read. */
export function parseEnvironments(
  rows: readonly { id: string; status: string; expires_at: Date | string; created_at: Date | string }[],
): InventoryEnvironment[] {
  return rows.map((r) => ({
    id: r.id,
    status: r.status,
    expiresAt: new Date(r.expires_at),
    createdAt: new Date(r.created_at),
  }));
}

/** The AWS clients of one region, under the default credential chain (the profile is chosen by AWS_PROFILE). */
export function createInventoryClients(region: string): Clients & { ec2: EC2Client; ecs: ECSClient } {
  return {
    ecs: new ECSClient({ region }),
    ec2: new EC2Client({ region }),
    logs: new CloudWatchLogsClient({ region }),
    ssm: new SSMClient({ region }),
    tagging: new ResourceGroupsTaggingAPIClient({ region }),
  };
}

/** The caller's account. Uses the same default credential chain as `createInventoryClients`. */
export async function callerAccount(region: string): Promise<string> {
  const out = await new STSClient({ region }).send(new GetCallerIdentityCommand({}));
  if (out.Account === undefined) throw new Error('GetCallerIdentity returned no account');
  return out.Account;
}

function kindOf(arn: string): { service: string; kind: string; id: string } {
  const parts = arn.split(':');
  const resource = parts.slice(5).join(':');
  const [kind = '', ...rest] = resource.split('/');
  return { service: parts[2] ?? '', kind, id: rest.join('/') };
}

async function listAllRules(ec2: EC2Client, groupId: string): Promise<SecurityGroupRule[]> {
  const out: SecurityGroupRule[] = [];
  let token: string | undefined;
  do {
    const page = await ec2.send(
      new DescribeSecurityGroupRulesCommand({
        Filters: [{ Name: 'group-id', Values: [groupId] }],
        ...(token === undefined ? {} : { NextToken: token }),
      }),
    );
    out.push(...(page.SecurityGroupRules ?? []));
    token = page.NextToken === '' ? undefined : page.NextToken;
  } while (token !== undefined);
  return out;
}

function isManaged(tags: Record<string, string> | undefined): boolean {
  return tags?.[MANAGED_TAG] === 'true';
}

/**
 * Sweeps one region. Each query that fails is recorded in `failures` and the rest of the sweep goes on, so a single
 * denied call cannot hide the other findings, and the exit code still becomes 4.
 */
export async function inventoryRegion(input: {
  clients: Clients & { ec2: EC2Client; ecs: ECSClient };
  region: string;
  cluster?: string;
  environments: readonly InventoryEnvironment[];
  now: Date;
}): Promise<RegionReport> {
  const { clients } = input;
  const clusterName = input.cluster ?? SANDBOX_CLUSTER;
  const failures: QueryFailure[] = [];
  const attempt = async <T>(query: string, fallback: T, fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      const name = err instanceof Error ? err.name : 'UnknownError';
      const message = err instanceof Error ? err.message.slice(0, 200) : '';
      failures.push({ query, error: message === '' ? name : `${name}: ${message}` });
      return fallback;
    }
  };

  // 1. Tagged resources, each confirmed by its own describe call (CF-084). Deleted or stopped ones are dropped.
  const tagged = await attempt('tag:GetResources', [], () =>
    listTagged({ tagging: clients.tagging, filters: { [MANAGED_TAG]: 'true' } }),
  );
  const confirmed: { found: FoundResource; component: string | null; groupId: string | null }[] = [];
  for (const r of tagged) {
    const d = await attempt(`describe ${r.arn}`, null, () => describeResource(clients, r.arn));
    if (d === null || !d.active) continue;
    const { service, kind } = kindOf(r.arn);
    confirmed.push({
      found: {
        arn: r.arn,
        type: d.awsType === '' ? `${service}:${kind}` : d.awsType,
        status: d.status ?? 'present',
        environmentId: r.tags['cloudforge.env'] ?? null,
      },
      component: r.tags['cloudforge.component'] ?? null,
      groupId: d.awsType === 'aws_security_group' ? kindOf(r.arn).id : null,
    });
  }
  const bootstrap = confirmed.filter((c) => c.component === BOOTSTRAP_COMPONENT).map((c) => c.found);
  const resources = confirmed.filter((c) => c.component !== BOOTSTRAP_COMPONENT).map((c) => c.found);

  // 2. Rules inside managed groups. Rules are listed for every managed group, so an untagged rule is seen even though
  // the tag search cannot find it.
  const bootstrapUntaggedRules: RuleFinding[] = [];
  const untaggedRules: RuleFinding[] = [];
  for (const group of confirmed.filter((c) => c.groupId !== null)) {
    const groupId = group.groupId ?? '';
    const rules = await attempt(`rules of ${groupId}`, [], () => listAllRules(clients.ec2, groupId));
    for (const rule of rules) {
      if (isManaged(Object.fromEntries((rule.Tags ?? []).map((t) => [t.Key ?? '', t.Value ?? ''])))) continue;
      const finding: RuleFinding = {
        groupId,
        ruleId: rule.SecurityGroupRuleId ?? '',
        direction: rule.IsEgress === true ? 'egress' : 'ingress',
        cidr: rule.CidrIpv4 ?? null,
      };
      if (group.component === BOOTSTRAP_COMPONENT) bootstrapUntaggedRules.push(finding);
      else untaggedRules.push(finding);
    }
  }

  // 3. The sandbox cluster. A cluster that does not exist yet is not an error and has no tasks.
  const exists = await attempt('ecs:DescribeClusters', false, async () => {
    const out = await clients.ecs.send(new DescribeClustersCommand({ clusters: [clusterName] }));
    const found = (out.clusters ?? []).some((c) => c.clusterName === clusterName && c.status !== 'INACTIVE');
    const missing = (out.failures ?? []).some((f) => f.reason === 'MISSING');
    if (!found && !missing && (out.failures ?? []).length > 0) {
      throw new Error(
        `DescribeClusters failed: ${(out.failures ?? []).map((f) => f.reason ?? '').join(', ')}`,
      );
    }
    return found;
  });
  const runningTasks: TaskFinding[] = [];
  if (exists) {
    const arns = await attempt('ecs:ListTasks', [] as string[], async () => {
      const all: string[] = [];
      let token: string | undefined;
      do {
        const page = await clients.ecs.send(
          new ListTasksCommand({
            cluster: clusterName,
            desiredStatus: 'RUNNING',
            ...(token === undefined ? {} : { nextToken: token }),
          }),
        );
        all.push(...(page.taskArns ?? []));
        token = page.nextToken === '' ? undefined : page.nextToken;
      } while (token !== undefined);
      return all;
    });
    for (let i = 0; i < arns.length; i += 100) {
      const chunk = arns.slice(i, i + 100);
      const described = await attempt('ecs:DescribeTasks', null, () =>
        clients.ecs.send(new DescribeTasksCommand({ cluster: clusterName, tasks: chunk, include: ['TAGS'] })),
      );
      for (const task of described?.tasks ?? []) {
        runningTasks.push({
          taskArn: task.taskArn ?? '',
          lastStatus: task.lastStatus ?? 'UNKNOWN',
          tagged: (task.tags ?? []).some((t) => t.key === MANAGED_TAG),
        });
      }
    }
  }

  // 4. Environments: the union of tagged environments and the database's environments that are not deleted.
  const byId = new Map(input.environments.map((e) => [e.id, e] as const));
  const countByEnv = new Map<string, FoundResource[]>();
  const orphans: FoundResource[] = [];
  for (const r of resources) {
    const env = r.environmentId;
    if (env === null) {
      orphans.push(r);
      continue;
    }
    const known = byId.get(env);
    if (known === undefined || known.status === 'deleted') orphans.push(r);
    countByEnv.set(env, [...(countByEnv.get(env) ?? []), r]);
  }
  const ids = new Set<string>([...countByEnv.keys()]);
  for (const e of input.environments) if (e.status !== 'deleted') ids.add(e.id);
  const environments: EnvironmentSummary[] = [...ids].sort().map((id) => {
    const db = byId.get(id);
    const list = countByEnv.get(id) ?? [];
    return {
      environmentId: id,
      dbStatus: db?.status ?? null,
      expired: db !== undefined && db.status !== 'deleted' && db.expiresAt.getTime() < input.now.getTime(),
      resourceCount: list.length,
      types: [...new Set(list.map((r) => r.type))].sort(),
      oldestCreated: db === undefined ? null : db.createdAt.toISOString(),
    };
  });

  return {
    region: input.region,
    cluster: { name: clusterName, exists },
    bootstrap,
    bootstrapUntaggedRules,
    resources,
    environments,
    orphans,
    untaggedRules,
    runningTasks,
    failures,
  };
}

/** Human-readable report for one or more regions, ending with the result line. */
export function formatReport(reports: readonly RegionReport[], account: string): string {
  const lines: string[] = [`Account ${account}`];
  for (const r of reports) {
    lines.push('', `Region ${r.region}`);
    lines.push(`  Bootstrap (not a finding): ${String(r.bootstrap.length)} resource(s)`);
    for (const b of r.bootstrap) lines.push(`    ${b.type}  ${b.status}  ${b.arn}`);
    for (const u of r.bootstrapUntaggedRules) lines.push(`    untagged rule ${u.ruleId} in ${u.groupId}`);
    lines.push(`  Environments (table):`);
    if (r.environments.length === 0) lines.push('    none');
    for (const e of r.environments) {
      lines.push(
        `    ${e.environmentId}  db=${e.dbStatus ?? 'not in database'}  expired=${String(e.expired)}  ` +
          `resources=${String(e.resourceCount)}  types=${e.types.join(',') || '-'}  created=${e.oldestCreated ?? '-'}`,
      );
    }
    lines.push(`  Resources outside bootstrap (findings): ${String(r.resources.length)}`);
    for (const f of r.resources) lines.push(`    ${f.type}  ${f.status}  ${f.arn}`);
    lines.push(`  Orphans: ${String(r.orphans.length)}`);
    lines.push(`  Untagged rules in managed groups: ${String(r.untaggedRules.length)}`);
    for (const u of r.untaggedRules)
      lines.push(`    ${u.ruleId} in ${u.groupId} (${u.direction}, ${u.cidr ?? '-'})`);
    lines.push(`  Cluster ${r.cluster.name}: ${r.cluster.exists ? 'exists' : 'does not exist'}`);
    lines.push(`  Running tasks: ${String(r.runningTasks.length)}`);
    for (const t of r.runningTasks)
      lines.push(`    ${t.taskArn}  ${t.lastStatus}  tagged=${String(t.tagged)}`);
    for (const f of r.failures) lines.push(`  FAILED query ${f.query}: ${f.error}`);
  }
  const code = exitCodeOf(reports);
  if (code === EXIT.clean) {
    lines.push('', 'Result: clean. Only bootstrap resources were found. Exit 0.');
  } else {
    const reasons = reports.flatMap((r) => [
      ...findingsOf(r).map((f) => `${r.region}: ${f}`),
      ...r.failures.map((f) => `${r.region}: query failed (${f.query})`),
    ]);
    lines.push('', `Result: NOT clean (${reasons.join('; ')}). Exit ${String(code)}.`);
  }
  return lines.join('\n');
}

/** COST_MODEL section 8, with the commands filled in. Printed only; this tool does not run them. */
export function checklistText(input: { profile: string; region: string }): string {
  const p = `--profile ${input.profile} --region ${input.region}`;
  return [
    'Cleanup checklist (COST_MODEL section 8)',
    '',
    '1. All CloudForge environments are deleted, and none needs intervention.',
    '   pnpm aws:inventory --profile ' + input.profile,
    '',
    '2. The inventory shows zero resources outside bootstrap, and exit code 0.',
    '   pnpm aws:inventory --profile ' + input.profile,
    '',
    '3. The sandbox cluster has no running tasks, and no security groups, log groups or SSM parameters remain.',
    `   aws ecs list-tasks --cluster ${SANDBOX_CLUSTER} --desired-status RUNNING ${p}`,
    `   aws ec2 describe-security-groups --filters Name=tag:cloudforge.managed,Values=true ${p}`,
    `   aws logs describe-log-groups --log-group-name-prefix /cloudforge/cf- ${p}`,
    `   aws ssm get-parameters-by-path --path /cloudforge/ --recursive --query "Parameters[].Name" ${p}`,
    '',
    '4. CodeBuild has no running builds.',
    `   aws codebuild list-builds-for-project --project-name cloudforge-builder ${p}`,
    '',
    '5. Billing console: no unexpected services in the last 24 hours. (Manual, in the console.)',
    '',
    '6. If Mode D: the control-plane root is destroyed, RDS and ALB are deleted, and Secrets Manager secrets are',
    '   scheduled for deletion. (Manual, in the console.)',
  ].join('\n');
}
