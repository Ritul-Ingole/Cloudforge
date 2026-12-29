import {
  DescribeServicesCommand,
  DescribeTaskDefinitionCommand,
  DescribeTasksCommand,
} from '@aws-sdk/client-ecs';
import type { ECSClient } from '@aws-sdk/client-ecs';
import { DescribeSecurityGroupRulesCommand, DescribeSecurityGroupsCommand } from '@aws-sdk/client-ec2';
import type { EC2Client } from '@aws-sdk/client-ec2';
import { DescribeLogGroupsCommand } from '@aws-sdk/client-cloudwatch-logs';
import type { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import { GetParametersCommand } from '@aws-sdk/client-ssm';
import type { SSMClient } from '@aws-sdk/client-ssm';
import { GetResourcesCommand } from '@aws-sdk/client-resource-groups-tagging-api';
import type { ResourceGroupsTaggingAPIClient } from '@aws-sdk/client-resource-groups-tagging-api';
import { AdapterError } from '../types.js';
import type { IRResource } from '@cloudforge/compiler';
import type { ObservedResource } from '../types.js';

/**
 * Tag-based inventory and destroy verification (AWS_ARCHITECTURE section 5).
 *
 * `tag:GetResources` also returns resources that are deleted, INACTIVE or stopped. A tag-API result counts as present
 * only when the service's own describe call confirms it: a security group that exists, an ACTIVE task definition or
 * service (ACTIVE or DRAINING), a task whose last status is not STOPPED, a log group with that exact name, a parameter that GetParameters
 * returns. Not-found results are ignored. A resource type with no describe call here counts as present (fail closed).
 *
 * `observeTagged` also maps each confirmed resource to its IR address (the worker needs it to store the resource).
 */

export type TaggedResource = { arn: string; tags: Record<string, string> };

export type Clients = {
  ecs: ECSClient;
  ec2: EC2Client;
  ssm: SSMClient;
  logs: CloudWatchLogsClient;
  tagging: ResourceGroupsTaggingAPIClient;
};

export type Described = {
  active: boolean;
  /** The service's own status word (ACTIVE, INACTIVE, RUNNING, present, ...). Only for display. */
  status?: string;
  /** AWS type of the resource, as the IR names it. Null when the type is not part of the IR. */
  awsType: string;
  cidr?: string;
  fromPort?: number;
  isEgress?: boolean;
};

/** All resources that carry the tag pair, across pages. */
export async function listTagged(input: {
  tagging: ResourceGroupsTaggingAPIClient;
  filters: Record<string, string>;
}): Promise<TaggedResource[]> {
  const out: TaggedResource[] = [];
  let token: string | undefined;
  do {
    const page = await input.tagging.send(
      new GetResourcesCommand({
        TagFilters: Object.entries(input.filters).map(([Key, v]) => ({ Key, Values: [v] })),
        ...(token === undefined ? {} : { PaginationToken: token }),
      }),
    );
    for (const m of page.ResourceTagMappingList ?? []) {
      if (m.ResourceARN === undefined) continue;
      const tags = Object.fromEntries(
        (m.Tags ?? []).filter((t) => t.Key !== undefined).map((t) => [t.Key ?? '', t.Value ?? '']),
      );
      out.push({ arn: m.ResourceARN, tags });
    }
    token = page.PaginationToken === '' ? undefined : page.PaginationToken;
  } while (token !== undefined);
  return out;
}

/** The resource part of an ARN (everything after the account), and its first path segment. */
function parse(arn: string): { service: string; resource: string; kind: string; rest: string[] } {
  const parts = arn.split(':');
  const resource = parts.slice(5).join(':');
  const [kind = '', ...rest] = resource.split('/');
  return { service: parts[2] ?? '', resource, kind, rest };
}

/** Describes one tagged resource with the service's own call. Throws only for unexpected service errors. */
export async function describeResource(clients: Clients, arn: string): Promise<Described> {
  const p = parse(arn);
  if (p.service === 'ec2' && p.kind === 'security-group') {
    const id = p.rest.join('/');
    try {
      const out = await clients.ec2.send(new DescribeSecurityGroupsCommand({ GroupIds: [id] }));
      const found = (out.SecurityGroups ?? []).length > 0;
      return { active: found, awsType: 'aws_security_group', status: found ? 'present' : 'absent' };
    } catch (err) {
      if (isNotFound(err)) return { active: false, awsType: 'aws_security_group' };
      throw err;
    }
  }
  if (p.service === 'ec2' && p.kind === 'security-group-rule') {
    const id = p.rest.join('/');
    try {
      const out = await clients.ec2.send(
        new DescribeSecurityGroupRulesCommand({ SecurityGroupRuleIds: [id] }),
      );
      const rule = out.SecurityGroupRules?.[0];
      if (rule === undefined) return { active: false, awsType: '' };
      const isEgress = rule.IsEgress === true;
      return {
        active: true,
        status: 'present',
        awsType: isEgress ? 'aws_vpc_security_group_egress_rule' : 'aws_vpc_security_group_ingress_rule',
        ...(rule.CidrIpv4 === undefined ? {} : { cidr: rule.CidrIpv4 }),
        ...(rule.FromPort === undefined ? {} : { fromPort: rule.FromPort }),
        isEgress,
      };
    } catch (err) {
      if (isNotFound(err)) return { active: false, awsType: '' };
      throw err;
    }
  }
  if (p.service === 'ecs' && p.kind === 'task-definition') {
    try {
      const out = await clients.ecs.send(new DescribeTaskDefinitionCommand({ taskDefinition: arn }));
      const status = out.taskDefinition?.status ?? 'absent';
      return { active: status === 'ACTIVE', awsType: 'aws_ecs_task_definition', status };
    } catch (err) {
      if (isNotFound(err)) return { active: false, awsType: 'aws_ecs_task_definition' };
      throw err;
    }
  }
  if (p.service === 'ecs' && p.kind === 'service') {
    const [cluster = '', service = ''] = p.rest;
    const out = await clients.ecs.send(new DescribeServicesCommand({ cluster, services: [service] }));
    const found = out.services?.[0];
    return {
      // DRAINING is still running tasks, so it counts as present; only INACTIVE (deleted) does not.
      active: found !== undefined && (found.status === 'ACTIVE' || found.status === 'DRAINING'),
      awsType: 'aws_ecs_service',
      status: found?.status ?? 'absent',
    };
  }
  if (p.service === 'ecs' && p.kind === 'task') {
    // arn:aws:ecs:<region>:<acct>:task/<cluster>/<taskId>: a stopped task is gone for destroy purposes.
    const [cluster = ''] = p.rest;
    const out = await clients.ecs.send(new DescribeTasksCommand({ cluster, tasks: [arn] }));
    const task = out.tasks?.[0];
    return {
      active: task !== undefined && task.lastStatus !== 'STOPPED',
      awsType: '',
      status: task?.lastStatus ?? 'absent',
    };
  }
  if (p.service === 'logs' && p.resource.startsWith('log-group:')) {
    const name = p.resource.slice('log-group:'.length).replace(/:\*$/, '');
    const out = await clients.logs.send(new DescribeLogGroupsCommand({ logGroupNamePrefix: name }));
    const active = (out.logGroups ?? []).some((g) => g.logGroupName === name);
    return { active, awsType: 'aws_cloudwatch_log_group', status: active ? 'present' : 'absent' };
  }
  if (p.service === 'ssm' && p.kind === 'parameter') {
    const name = `/${p.rest.join('/')}`;
    const out = await clients.ssm.send(new GetParametersCommand({ Names: [name] }));
    const found = (out.Parameters ?? []).length > 0;
    return { active: found, awsType: '', status: found ? 'present' : 'absent' };
  }
  // A type with no describe call here: fail closed.
  return { active: true, awsType: '' };
}

function isNotFound(err: unknown): boolean {
  const name = err instanceof Error ? err.name : '';
  return /NotFound|InvalidGroup|InvalidParameter|ResourceNotFound|ServiceNotFound|ClusterNotFound/.test(name);
}

/** The IR address for a confirmed resource, or null when the IR has no resource for it. */
function addressOf(
  expected: readonly IRResource[],
  d: Described,
  tags: Record<string, string>,
): string | null {
  if (d.awsType === 'aws_vpc_security_group_ingress_rule') {
    // The IR names this rule by its for_each key (`component|cidr`); the indexed address is the same form conformance uses.
    const key = `${tags['cloudforge.component'] ?? ''}|${d.cidr ?? ''}`;
    const rule = expected.find((r) => r.type === d.awsType && (r.forEachKeys ?? []).includes(key));
    return rule === undefined ? null : `${rule.address}["${key}"]`;
  }
  if (d.awsType === '') return null;
  const same = expected.filter((r) => r.type === d.awsType);
  return same.length === 1 ? (same[0]?.address ?? null) : null;
}

/**
 * Destroy verification: the environment's tag must return nothing that is still active. Retries `retries` times,
 * `delayMs` apart. Throws `TF_STATE_MISMATCH` with the active ARNs otherwise.
 */
export async function verifyAbsent(input: {
  clients: Clients;
  environmentId: string;
  retries: number;
  delayMs: number;
  sleep(ms: number): Promise<void>;
}): Promise<void> {
  let active: string[];
  for (let attempt = 0; ; attempt += 1) {
    active = [];
    for (const r of await listTagged({
      tagging: input.clients.tagging,
      filters: { 'cloudforge.env': input.environmentId },
    })) {
      if ((await describeResource(input.clients, r.arn)).active) active.push(r.arn);
    }
    if (active.length === 0) return;
    if (attempt >= input.retries) break;
    await input.sleep(input.delayMs);
  }
  throw new AdapterError('TF_STATE_MISMATCH', `Resources still exist after destroy: ${active.join(', ')}.`);
}

/** Observed resources of an environment or of the whole account. Only confirmed (active) resources are reported. */
export async function observeTagged(input: {
  clients: Clients;
  filters: Record<string, string>;
  expected: readonly IRResource[];
}): Promise<ObservedResource[]> {
  const out: ObservedResource[] = [];
  for (const r of await listTagged({ tagging: input.clients.tagging, filters: input.filters })) {
    const d = await describeResource(input.clients, r.arn);
    if (!d.active) continue;
    const attributes: ObservedResource['attributes'] = {};
    if (d.cidr !== undefined) attributes.cidr_ipv4 = d.cidr;
    if (d.fromPort !== undefined) attributes.from_port = d.fromPort;
    out.push({
      address: addressOf(input.expected, d, r.tags),
      type: d.awsType,
      providerId: r.arn,
      labels: r.tags,
      attributes,
      present: true,
    });
  }
  return out;
}
