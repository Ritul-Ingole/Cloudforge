import type { Endpoint } from '@cloudforge/contracts';
import type { IRResource } from '@cloudforge/compiler';
import { runDocker, type DockerRunResult } from '../build/docker-cli.js';
import { buildDockerEnv } from '../build/local-docker.js';
import type { LocalDockerSettings, ObservedResource, ObserveOutput } from '../types.js';
import { AdapterError } from '../types.js';

/**
 * Reads the Docker objects of an environment or of the whole host (TERRAFORM_EXECUTION section 9). Every call
 * is argv only through `runDocker`, with the child environment from `buildDockerEnv`. Host ports come from
 * `docker inspect` by label, because the `output` command is not in the allowlist.
 */

const DOCKER_TIMEOUT_MS = 60_000;
const INSPECT_CHUNK = 5;
/** Docker label filter for every CloudForge-managed object. The `label=` prefix is required: a bare key is not a valid filter. */
const MANAGED = ['label=cloudforge.managed=true'];

/** The fields of `docker inspect` the adapter reads. Everything else is ignored. */
export type Inspected = {
  Id: string;
  Name: string;
  Labels?: Record<string, string> | null;
  Config?: { Labels?: Record<string, string> | null } | null;
  NetworkSettings?: { Ports?: Record<string, { HostPort: string }[] | null> | null } | null;
  State?: { Status?: string; Health?: { Status?: string } | null } | null;
};

export type DockerKind = 'container' | 'network';

/** The Docker child environment for these settings: PATH, HOME, DOCKER_BUILDKIT and DOCKER_HOST when set. */
export function dockerEnvOf(settings: LocalDockerSettings): Record<string, string> {
  return buildDockerEnv({
    path: settings.path,
    home: settings.home,
    ...(settings.dockerHost !== null ? { dockerHost: settings.dockerHost } : {}),
  });
}

/** Runs one Docker command. Errors that stop the command are returned, not thrown. */
export async function dockerRun(
  settings: LocalDockerSettings,
  argv: string[],
  signal: AbortSignal,
  captureStdout: boolean,
  timeoutMs = DOCKER_TIMEOUT_MS,
): Promise<DockerRunResult> {
  return runDocker({
    bin: 'docker',
    argv,
    env: dockerEnvOf(settings),
    signal,
    timeoutMs,
    graceMs: 2_000,
    onLine: () => undefined,
    captureStdout,
  });
}

/** Object IDs of one kind that match every label filter. Throws when the daemon cannot be asked. */
export async function listIds(
  settings: LocalDockerSettings,
  kind: DockerKind,
  filters: string[],
  signal: AbortSignal,
): Promise<string[]> {
  const flags = filters.flatMap((f) => ['--filter', f]);
  const argv =
    kind === 'container'
      ? ['ps', '-a', '-q', '--no-trunc', ...flags]
      : ['network', 'ls', '-q', '--no-trunc', ...flags];
  const result = await dockerRun(settings, argv, signal, true);
  assertDockerOk(result, 'list Docker objects');
  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^[a-f0-9]{12,64}$/.test(line));
}

/** `docker inspect` for the given IDs, in chunks so the capped output is never cut. */
export async function inspectIds(
  settings: LocalDockerSettings,
  kind: DockerKind,
  ids: string[],
  signal: AbortSignal,
): Promise<Inspected[]> {
  const out: Inspected[] = [];
  for (let i = 0; i < ids.length; i += INSPECT_CHUNK) {
    const chunk = ids.slice(i, i + INSPECT_CHUNK);
    const result = await dockerRun(settings, ['inspect', '--type', kind, ...chunk], signal, true);
    assertDockerOk(result, 'inspect Docker objects');
    const parsed: unknown = JSON.parse(result.stdout);
    if (Array.isArray(parsed)) out.push(...(parsed as Inspected[]));
  }
  return out;
}

/** Maps a failed Docker command to the adapter error: a daemon that is down is TARGET_UNAVAILABLE. */
export function assertDockerOk(result: DockerRunResult, what: string): void {
  if (result.spawnFailed || result.daemonDown) {
    throw new AdapterError('TARGET_UNAVAILABLE', `The Docker daemon is not reachable (could not ${what}).`);
  }
  if (result.interrupted !== null)
    throw new AdapterError('TF_PLAN_FAILED', `Docker timed out: could not ${what}.`);
  if (result.exitCode !== 0) throw new AdapterError('TF_PLAN_FAILED', `Docker could not ${what}.`);
}

/** The host port of the first published port of a container, or null. */
export function hostPortOf(c: Inspected): string | null {
  const ports = c.NetworkSettings?.Ports ?? {};
  for (const mappings of Object.values(ports)) {
    const first = mappings?.find((m) => m.HostPort !== '');
    if (first !== undefined) return first.HostPort;
  }
  return null;
}

function labelsOf(obj: Inspected): Record<string, string> {
  return { ...(obj.Config?.Labels ?? obj.Labels ?? {}) };
}

function toObserved(kind: DockerKind, obj: Inspected, address: string | null): ObservedResource {
  return {
    address,
    type: kind === 'container' ? 'docker_container' : 'docker_network',
    providerId: obj.Id,
    labels: labelsOf(obj),
    attributes: {
      name: obj.Name.replace(/^\//, ''),
      state: obj.State?.Status ?? null,
      health: obj.State?.Health?.Status ?? null,
    },
    present: true,
  };
}

/** Reads every container and network of one environment, and maps the expected IR resources to them. */
export async function observeEnvironment(
  settings: LocalDockerSettings,
  environmentId: string,
  expected: readonly IRResource[],
  signal: AbortSignal,
): Promise<ObserveOutput> {
  const filter = [`label=cloudforge.env=${environmentId}`];
  const containers = await inspectIds(
    settings,
    'container',
    await listIds(settings, 'container', filter, signal),
    signal,
  );
  const networks = await inspectIds(
    settings,
    'network',
    await listIds(settings, 'network', filter, signal),
    signal,
  );
  const found = [
    ...containers.map((c) => ({ kind: 'container' as const, obj: c })),
    ...networks.map((n) => ({ kind: 'network' as const, obj: n })),
  ];

  const resources: ObservedResource[] = expected.map((resource) => {
    const wantKind: DockerKind = resource.type === 'docker_network' ? 'network' : 'container';
    const match = found.find(
      (f) =>
        f.kind === wantKind &&
        (resource.component === null || labelsOf(f.obj)['cloudforge.component'] === resource.component),
    );
    if (match === undefined) {
      return {
        address: resource.address,
        type: resource.type,
        providerId: '',
        labels: {},
        attributes: {},
        present: false,
      };
    }
    return toObserved(wantKind, match.obj, resource.address);
  });

  const endpoints: Endpoint[] = [];
  for (const c of containers) {
    const component = labelsOf(c)['cloudforge.component'];
    const port = hostPortOf(c);
    if (component !== undefined && port !== null) {
      endpoints.push({ component, url: `http://127.0.0.1:${port}`, protocol: 'http' });
    }
  }
  endpoints.sort((a, b) => (a.component < b.component ? -1 : a.component > b.component ? 1 : 0));
  return { resources, endpoints };
}

/** One environment of one organization: the identity an object must carry in its labels to be removed. */
export type Owner = { organizationId: string; environmentId: string };

/** The three label filters that select the objects of one environment. Never fewer: `managed` alone matches every environment. */
export function ownerFilters(owner: Owner): string[] {
  return [
    'label=cloudforge.managed=true',
    `label=cloudforge.org=${owner.organizationId}`,
    `label=cloudforge.env=${owner.environmentId}`,
  ];
}

/** True when the inspected object carries all three ownership labels with this owner's values. */
export function carriesOwnerLabels(obj: Inspected, owner: Owner): boolean {
  const labels = labelsOf(obj);
  return (
    labels['cloudforge.managed'] === 'true' &&
    labels['cloudforge.org'] === owner.organizationId &&
    labels['cloudforge.env'] === owner.environmentId
  );
}

export type RemoveOwnedResult = {
  /** Full ids of the objects that were removed. */
  removed: string[];
  /** Full ids of listed objects whose labels did not match when inspected, so they were left alone. */
  skipped: string[];
};

/** `docker inspect` of one object, or null when it does not exist (any non-zero exit). Never removes anything. */
async function inspectOne(
  settings: LocalDockerSettings,
  kind: DockerKind,
  id: string,
  signal: AbortSignal,
): Promise<Inspected | null> {
  const result = await dockerRun(settings, ['inspect', '--type', kind, id], signal, true);
  if (result.spawnFailed || result.daemonDown) {
    throw new AdapterError(
      'TARGET_UNAVAILABLE',
      'The Docker daemon is not reachable (could not inspect an object).',
    );
  }
  if (result.interrupted !== null) {
    throw new AdapterError('TF_DESTROY_FAILED', 'Docker timed out: could not inspect an object.');
  }
  if (result.exitCode !== 0) return null;
  try {
    const parsed: unknown = JSON.parse(result.stdout);
    return Array.isArray(parsed) && parsed.length > 0 ? (parsed[0] as Inspected) : null;
  } catch {
    throw new AdapterError('TF_DESTROY_FAILED', 'Docker returned an unreadable answer for an object.');
  }
}

/**
 * Removes the containers or networks of one environment that are not in `keep`. Used by the destroy sweep and by
 * `removeLeftovers`, so both follow one rule: the object is listed by all three ownership labels, inspected again
 * right before the removal, and removed by its full id only when the inspected labels still match. A container goes
 * with `rm -f -v`, which also removes its anonymous volumes (as the Terraform provider does). An object that is
 * already gone counts as removed by someone else, so a second call removes nothing and does not fail.
 */
export async function removeOwned(
  settings: LocalDockerSettings,
  kind: DockerKind,
  owner: Owner,
  keep: ReadonlySet<string>,
  signal: AbortSignal,
): Promise<RemoveOwnedResult> {
  let ids: string[];
  try {
    ids = await listIds(settings, kind, ownerFilters(owner), signal);
  } catch (err) {
    if (err instanceof AdapterError && err.code === 'TF_PLAN_FAILED') {
      throw new AdapterError('TF_DESTROY_FAILED', err.message);
    }
    throw err;
  }
  const result: RemoveOwnedResult = { removed: [], skipped: [] };
  for (const id of ids) {
    if (keep.has(id)) continue;
    const obj = await inspectOne(settings, kind, id, signal);
    if (obj === null) continue;
    if (obj.Id !== id || !carriesOwnerLabels(obj, owner)) {
      result.skipped.push(id);
      continue;
    }
    const argv = kind === 'container' ? ['rm', '-f', '-v', id] : ['network', 'rm', id];
    const rm = await dockerRun(settings, argv, signal, false);
    if (rm.spawnFailed || rm.daemonDown) {
      throw new AdapterError(
        'TARGET_UNAVAILABLE',
        `The Docker daemon is not reachable (could not remove a ${kind}).`,
      );
    }
    if (rm.interrupted !== null || rm.exitCode !== 0) {
      if ((await inspectOne(settings, kind, id, signal)) === null) continue;
      throw new AdapterError('TF_DESTROY_FAILED', `Docker could not remove ${kind} ${id.slice(0, 12)}.`);
    }
    result.removed.push(id);
  }
  return result;
}

/** Every managed container and network on the host, for the orphan scan. */
export async function discoverHost(
  settings: LocalDockerSettings,
  signal: AbortSignal,
): Promise<ObservedResource[]> {
  const containers = await inspectIds(
    settings,
    'container',
    await listIds(settings, 'container', MANAGED, signal),
    signal,
  );
  const networks = await inspectIds(
    settings,
    'network',
    await listIds(settings, 'network', MANAGED, signal),
    signal,
  );
  return [
    ...containers.map((c) => toObserved('container', c, null)),
    ...networks.map((n) => toObserved('network', n, null)),
  ];
}
