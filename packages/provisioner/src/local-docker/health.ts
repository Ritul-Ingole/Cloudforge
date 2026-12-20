import type { Candidate } from '@cloudforge/compiler';
import type { Endpoint } from '@cloudforge/contracts';
import { dockerRun } from './observe.js';
import type { HealthOutput, LocalDockerSettings } from '../types.js';

/**
 * Health checks of a local_docker environment (TERRAFORM_EXECUTION section 10).
 *
 * - A published HTTP component is checked over its host port: GET `<endpoint><health_path>`, 2xx is healthy.
 * - An internal HTTP component is checked inside its container with `wget`, so the image must ship `wget` or
 *   define its own HEALTHCHECK. A container with a Docker HEALTHCHECK is read from its health state instead.
 * - Postgres is checked from its Docker HEALTHCHECK state (the postgres module defines one).
 *
 * Each check retries every `health_interval_s` seconds until the shared deadline.
 */

const PROBE_TIMEOUT_MS = 2_000;
const EXEC_TIMEOUT_MS = 10_000;
const MAX_INTERVAL_S = 5;

export type HealthTarget = {
  component: string;
  name: string;
  kind: 'container' | 'postgres';
  publish: boolean;
  port: number;
  path: string;
  intervalSeconds: number;
};

type Attempt = { ok: boolean; status: number | null; error: string | null };

/** Waits until `attempt` succeeds or the deadline passes. Returns the number of attempts made. */
async function retry(
  deadline: number,
  intervalSeconds: number,
  attempt: () => Promise<Attempt>,
): Promise<{ attempts: number; last: Attempt }> {
  const pause = Math.min(Math.max(intervalSeconds, 1), MAX_INTERVAL_S) * 1000;
  let attempts = 0;
  let last: Attempt;
  for (;;) {
    attempts += 1;
    last = await attempt();
    if (last.ok || Date.now() + pause > deadline) return { attempts, last };
    await new Promise((resolve) => setTimeout(resolve, pause));
  }
}

/** The Docker health state of a container by name, or null when the image has no HEALTHCHECK. */
async function healthState(
  settings: LocalDockerSettings,
  name: string,
  signal: AbortSignal,
): Promise<{ exists: boolean; status: string | null }> {
  const result = await dockerRun(settings, ['inspect', '--type', 'container', name], signal, true);
  if (result.exitCode !== 0) return { exists: false, status: null };
  const parsed = JSON.parse(result.stdout) as { State?: { Health?: { Status?: string } | null } }[];
  const health = parsed[0]?.State?.Health;
  return { exists: health !== null && health !== undefined, status: health?.Status ?? null };
}

export function healthTargetsOf(candidate: Candidate): HealthTarget[] {
  const out: HealthTarget[] = [];
  for (const instance of candidate.ir.moduleInstances) {
    if (instance.component === null) continue;
    const inputs = instance.inputs;
    const name = typeof inputs.name === 'string' ? inputs.name : '';
    if (instance.moduleId === 'ld-postgres') {
      out.push({
        component: instance.component,
        name,
        kind: 'postgres',
        publish: false,
        port: 5432,
        path: '',
        intervalSeconds: 5,
      });
    } else if (instance.moduleId === 'ld-container-service') {
      out.push({
        component: instance.component,
        name,
        kind: 'container',
        publish: inputs.publish === true,
        port: typeof inputs.port === 'number' ? inputs.port : 0,
        path: typeof inputs.health_path === 'string' ? inputs.health_path : '/',
        intervalSeconds: typeof inputs.health_interval_s === 'number' ? inputs.health_interval_s : 5,
      });
    }
  }
  return out.sort((a, b) => (a.component < b.component ? -1 : a.component > b.component ? 1 : 0));
}

export async function runHealthChecks(
  settings: LocalDockerSettings,
  targets: HealthTarget[],
  endpoints: Endpoint[],
  timeoutSeconds: number,
  signal: AbortSignal,
): Promise<HealthOutput> {
  const deadline = Date.now() + timeoutSeconds * 1000;
  const checks: HealthOutput['checks'] = [];
  for (const target of targets) {
    const probe = async (): Promise<Attempt> => {
      if (target.kind === 'postgres') {
        const state = await healthState(settings, target.name, signal);
        if (!state.exists) return { ok: false, status: null, error: 'no Docker HEALTHCHECK state' };
        return { ok: state.status === 'healthy', status: null, error: state.status };
      }
      const state = await healthState(settings, target.name, signal);
      if (state.exists) return { ok: state.status === 'healthy', status: null, error: state.status };
      if (target.publish) return probeHttp(endpoints, target, signal);
      return probeInside(settings, target, signal);
    };
    const { attempts, last } = await retry(deadline, target.intervalSeconds, probe);
    checks.push({
      component: target.component,
      attempts,
      lastStatus: last.status,
      ok: last.ok,
      error: last.ok ? null : (last.error ?? 'not healthy'),
    });
  }
  return { healthy: checks.every((c) => c.ok), checks };
}

async function probeHttp(endpoints: Endpoint[], target: HealthTarget, signal: AbortSignal): Promise<Attempt> {
  const endpoint = endpoints.find((e) => e.component === target.component);
  if (endpoint === undefined) return { ok: false, status: null, error: 'no host port is published' };
  try {
    const res = await fetch(`${endpoint.url}${target.path}`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]),
    });
    return { ok: res.status >= 200 && res.status < 300, status: res.status, error: null };
  } catch (err) {
    return { ok: false, status: null, error: err instanceof Error ? err.name : 'request failed' };
  }
}

async function probeInside(
  settings: LocalDockerSettings,
  target: HealthTarget,
  signal: AbortSignal,
): Promise<Attempt> {
  const url = `http://127.0.0.1:${String(target.port)}${target.path}`;
  const result = await dockerRun(
    settings,
    ['exec', target.name, 'wget', '-q', '-O', '/dev/null', url],
    signal,
    false,
    EXEC_TIMEOUT_MS,
  );
  if (result.exitCode === 0) return { ok: true, status: 200, error: null };
  return { ok: false, status: null, error: 'wget inside the container failed (is wget installed?)' };
}
