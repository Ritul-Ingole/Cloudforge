import { DescribeTasksCommand, ListTasksCommand } from '@aws-sdk/client-ecs';
import type { ECSClient } from '@aws-sdk/client-ecs';
import { DescribeNetworkInterfacesCommand } from '@aws-sdk/client-ec2';
import type { EC2Client } from '@aws-sdk/client-ec2';
import type { Candidate } from '@cloudforge/compiler';
import { AdapterError } from '../types.js';
import type { HealthOutput } from '../types.js';

/**
 * Health checks against the task's public IP (TERRAFORM_EXECUTION section 13). The worker host must be in the
 * environment's ingress CIDRs, or the checks time out. That is a documented limit of the MVP.
 *
 * The public IP is read from the running task's network interface. Timeout is at least 300 s.
 */

export const MIN_HEALTH_TIMEOUT_S = 300;

/** The public IP of the service's running task, or null when no task has one yet. */
export async function publicIpOf(input: {
  ecs: ECSClient;
  ec2: EC2Client;
  cluster: string;
  service: string;
}): Promise<string | null> {
  const listed = await input.ecs.send(
    new ListTasksCommand({ cluster: input.cluster, serviceName: input.service }),
  );
  const arns = listed.taskArns ?? [];
  if (arns.length === 0) return null;
  const described = await input.ecs.send(new DescribeTasksCommand({ cluster: input.cluster, tasks: arns }));
  const eniIds = (described.tasks ?? []).flatMap((task) =>
    (task.attachments ?? [])
      .flatMap((a) => a.details ?? [])
      .filter((d) => d.name === 'networkInterfaceId' && d.value !== undefined)
      .map((d) => d.value ?? ''),
  );
  if (eniIds.length === 0) return null;
  const enis = await input.ec2.send(new DescribeNetworkInterfacesCommand({ NetworkInterfaceIds: eniIds }));
  return (
    enis.NetworkInterfaces?.find((n) => n.Association?.PublicIp !== undefined)?.Association?.PublicIp ?? null
  );
}

export type HealthEndpoint = { component: string; port: number; path: string };

/**
 * The HTTP checks of an aws environment, built from the candidate (as local_docker builds its checks from the
 * candidate). A public component is one with an ingress rule: each rule's `forEachKeys` is `<component>|<cidr>`.
 * Each public component is checked on its container port at the task's public IP, with the container's health path.
 * Checks never come from the observed endpoints, which are empty until the task has an IP.
 */
export function awsHealthTargetsOf(candidate: Candidate): HealthEndpoint[] {
  const publicNames = new Set<string>();
  for (const resource of candidate.ir.resources) {
    if (resource.type !== 'aws_vpc_security_group_ingress_rule') continue;
    for (const key of resource.forEachKeys ?? []) publicNames.add(key.split('|')[0] ?? '');
  }
  const task = candidate.ir.moduleInstances.find((i) => i.instance === 'task');
  const containers = (task?.inputs.containers ?? []) as {
    name: string;
    port: number;
    health: { kind: string; path: string };
  }[];
  return [...publicNames]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((name) => {
      const container = containers.find((c) => c.name === name);
      if (container === undefined || container.health.kind !== 'http') {
        throw new AdapterError(
          'INTERNAL_WORKER_ERROR',
          `The public component ${name} has no HTTP health check.`,
        );
      }
      return { component: name, port: container.port, path: container.health.path };
    });
}

/**
 * Tries each endpoint until it answers 2xx or the deadline (an absolute `now()` time) passes. Every endpoint gets at
 * least one try. `fetchStatus` and `sleep` are injected for tests.
 */
export async function checkEndpoints(input: {
  ip: string;
  endpoints: HealthEndpoint[];
  deadline: number;
  fetchStatus(url: string, signal: AbortSignal): Promise<number>;
  sleep(ms: number): Promise<void>;
  now(): number;
  signal: AbortSignal;
}): Promise<HealthOutput> {
  const checks: HealthOutput['checks'] = [];
  for (const ep of input.endpoints) {
    const url = `http://${input.ip}:${String(ep.port)}${ep.path}`;
    let attempts = 0;
    let lastStatus: number | null = null;
    let ok = false;
    let error: string | null;
    for (;;) {
      if (input.signal.aborted) throw new AdapterError('TF_APPLY_FAILED', 'The health check was cancelled.');
      attempts += 1;
      try {
        lastStatus = await input.fetchStatus(url, input.signal);
        ok = lastStatus >= 200 && lastStatus < 300;
        error = ok ? null : `HTTP ${String(lastStatus)}`;
      } catch (err) {
        error = err instanceof Error ? err.name : 'request failed';
      }
      if (ok || input.now() >= input.deadline) break;
      await input.sleep(5_000);
    }
    checks.push({ component: ep.component, attempts, lastStatus, ok, error: ok ? null : error });
  }
  return { healthy: checks.every((c) => c.ok), checks };
}
