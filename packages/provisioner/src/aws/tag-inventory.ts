import { DescribeTaskDefinitionCommand, DescribeServicesCommand } from '@aws-sdk/client-ecs';
import type { ECSClient } from '@aws-sdk/client-ecs';
import { DescribeSecurityGroupRulesCommand, DescribeSecurityGroupsCommand } from '@aws-sdk/client-ec2';
import type { EC2Client } from '@aws-sdk/client-ec2';
import { GetParametersCommand } from '@aws-sdk/client-ssm';
import type { SSMClient } from '@aws-sdk/client-ssm';
import { GetResourcesCommand } from '@aws-sdk/client-resource-groups-tagging-api';
import type { ResourceGroupsTaggingAPIClient } from '@aws-sdk/client-resource-groups-tagging-api';
import { AdapterError } from '../types.js';
import type { ObservedResource } from '../types.js';

/**
 * Tag-based inventory and destroy verification (AWS_ARCHITECTURE section 5, CF-084 owner rule 1).
 *
 * `tag:GetResources` also returns resources that are deleted or INACTIVE. A tag-API result counts as present only
 * when the service's own describe call confirms it is active. Not-found and INACTIVE results are ignored.
 *
 * A type this module cannot confirm (for example a CloudWatch log group, whose client is not in TECH_STACK) counts
 * as present, so destroy fails closed until the owner decides on it.
 */

export type TaggedResource = { arn: string; tags: Record<string, string> };

type Clients = { ecs: ECSClient; ec2: EC2Client; ssm: SSMClient; tagging: ResourceGroupsTaggingAPIClient };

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

/** True when the service's describe call confirms that the resource exists and is active. */
export async function confirmedActive(clients: Clients, arn: string): Promise<boolean> {
  const parts = arn.split(':');
  const resource = parts.slice(5).join(':');
  const [kind, ...rest] = resource.split('/');
  const id = rest.join('/');
  if (parts[2] === 'ec2' && kind === 'security-group') {
    try {
      const out = await clients.ec2.send(new DescribeSecurityGroupsCommand({ GroupIds: [id] }));
      return (out.SecurityGroups ?? []).length > 0;
    } catch (err) {
      if (isNotFound(err)) return false;
      throw err;
    }
  }
  if (parts[2] === 'ec2' && kind === 'security-group-rule') {
    try {
      const out = await clients.ec2.send(
        new DescribeSecurityGroupRulesCommand({ SecurityGroupRuleIds: [id] }),
      );
      return (out.SecurityGroupRules ?? []).length > 0;
    } catch (err) {
      if (isNotFound(err)) return false;
      throw err;
    }
  }
  if (parts[2] === 'ecs' && resource.startsWith('task-definition/')) {
    try {
      const out = await clients.ecs.send(new DescribeTaskDefinitionCommand({ taskDefinition: arn }));
      return out.taskDefinition?.status === 'ACTIVE';
    } catch (err) {
      if (isNotFound(err)) return false;
      throw err;
    }
  }
  if (parts[2] === 'ecs' && kind === 'service') {
    const [cluster = '', service = ''] = rest;
    const clusterArn = `arn:${parts[1] ?? 'aws'}:ecs:${parts[3] ?? ''}:${parts[4] ?? ''}:cluster/${cluster}`;
    const out = await clients.ecs.send(
      new DescribeServicesCommand({ cluster: clusterArn, services: [service] }),
    );
    const found = out.services?.[0];
    return found !== undefined && found.status === 'ACTIVE';
  }
  if (parts[2] === 'ssm' && kind === 'parameter') {
    const name = `/${rest.join('/')}`;
    const out = await clients.ssm.send(new GetParametersCommand({ Names: [name] }));
    return (out.Parameters ?? []).length > 0;
  }
  // Types with no describe call in this module: fail closed.
  return true;
}

function isNotFound(err: unknown): boolean {
  const name = err instanceof Error ? err.name : '';
  return /NotFound|InvalidGroup|InvalidParameter|ResourceNotFound|ServiceNotFound|ClusterNotFound/.test(name);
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
      if (await confirmedActive(input.clients, r.arn)) active.push(r.arn);
    }
    if (active.length === 0) return;
    if (attempt >= input.retries) break;
    await input.sleep(input.delayMs);
  }
  throw new AdapterError('TF_STATE_MISMATCH', `Resources still exist after destroy: ${active.join(', ')}.`);
}

/** Observed resources of an environment or of the whole account (discovery). Only active resources are reported. */
export async function observeTagged(input: {
  clients: Clients;
  filters: Record<string, string>;
}): Promise<ObservedResource[]> {
  const out: ObservedResource[] = [];
  for (const r of await listTagged({ tagging: input.clients.tagging, filters: input.filters })) {
    if (!(await confirmedActive(input.clients, r.arn))) continue;
    out.push({
      address: null,
      type: r.arn.split(':')[2] ?? 'aws',
      providerId: r.arn,
      labels: r.tags,
      attributes: {},
      present: true,
    });
  }
  return out;
}
