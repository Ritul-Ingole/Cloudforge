import { DescribeTasksCommand, ListTasksCommand } from '@aws-sdk/client-ecs';
import type { ECSClient } from '@aws-sdk/client-ecs';
import { DescribeNetworkInterfacesCommand } from '@aws-sdk/client-ec2';
import type { EC2Client } from '@aws-sdk/client-ec2';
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
 * Polls each endpoint until it answers 2xx or the timeout ends. `fetchStatus` and `sleep` are injected for tests.
 */
export async function checkEndpoints(input: {
  ip: string;
  endpoints: HealthEndpoint[];
  timeoutSeconds: number;
  fetchStatus(url: string, signal: AbortSignal): Promise<number>;
  sleep(ms: number): Promise<void>;
  now(): number;
  signal: AbortSignal;
}): Promise<HealthOutput> {
  const timeoutMs = Math.max(input.timeoutSeconds, MIN_HEALTH_TIMEOUT_S) * 1000;
  const started = input.now();
  const checks: HealthOutput['checks'] = [];
  for (const ep of input.endpoints) {
    const url = `http://${input.ip}:${String(ep.port)}${ep.path}`;
    let attempts = 0;
    let lastStatus: number | null = null;
    let ok = false;
    let error: string | null = null;
    while (!ok && input.now() - started < timeoutMs) {
      if (input.signal.aborted) throw new AdapterError('TF_APPLY_FAILED', 'The health check was cancelled.');
      attempts += 1;
      try {
        lastStatus = await input.fetchStatus(url, input.signal);
        ok = lastStatus >= 200 && lastStatus < 300;
        error = ok ? null : `HTTP ${String(lastStatus)}`;
      } catch (err) {
        error = err instanceof Error ? err.name : 'request failed';
      }
      if (!ok) await input.sleep(5_000);
    }
    checks.push({ component: ep.component, attempts, lastStatus, ok, error: ok ? null : error });
  }
  return { healthy: checks.every((c) => c.ok), checks };
}
