/* eslint-disable no-restricted-properties -- test-only helper: the docker suite reads its own variables, never product config */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

/**
 * Helpers for the opt-in real-Docker tests (`pnpm test:docker`). Only `@cloudforge/test-utils` reads the
 * test-only variables here: `CF_TEST_DOCKER`, `DOCKER_HOST` and `TERRAFORM_BIN` (process environment first, then
 * the repository `.env`). Every command runs with argv only, never through a shell.
 *
 * With `CF_TEST_DOCKER=1` a missing tool FAILS the suite. Without it the suite is skipped with the reason.
 */

const run = promisify(execFile);

export const REPO_ROOT = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)));
/** Shared by all docker tests, so the Terraform provider downloads once. Runtime data, gitignored. */
export const SHARED_DATA_DIR = path.join(REPO_ROOT, '.cloudforge', 'docker-test-data');
export const PINNED_TERRAFORM = path.join(
  REPO_ROOT,
  '.cloudforge',
  'tools',
  'terraform',
  '1.16.7',
  'terraform',
);
export const TERRAFORM_MINOR = '1.16';
/** The base image of the demo API build, which the executor never pulls (`--pull=false`). */
export const NODE_BASE = 'node:24-alpine';

export type DockerTestEnv = {
  /** `unix://` socket for the Docker CLI, or null for the CLI default. */
  dockerHost: string | null;
  terraformBin: string;
  terraformVersion: string;
  home: string;
};

export type Resolution = { ok: true; env: DockerTestEnv } | { ok: false; reason: string };

/** `KEY=VALUE` lines of the repository `.env`. Only the values this module needs are read. */
function dotEnv(): Record<string, string> {
  const file = path.join(REPO_ROOT, '.env');
  if (!existsSync(file)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    if (m?.[1] !== undefined && m[2] !== undefined) out[m[1]] = m[2];
  }
  return out;
}

const testVar = (name: string, env: Record<string, string>): string | undefined => {
  const fromProcess = process.env[name];
  return fromProcess !== undefined && fromProcess !== '' ? fromProcess : env[name];
};

/** True when the suite was asked to fail instead of skip. `pnpm test:docker` sets it. */
export function strictDocker(): boolean {
  return process.env['CF_TEST_DOCKER'] === '1';
}

async function dockerArgs(host: string | null, argv: string[]): Promise<string> {
  const env: Record<string, string> = {
    PATH: process.env['PATH'] ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: process.env['HOME'] ?? '',
  };
  if (host !== null) env.DOCKER_HOST = host;
  const { stdout } = await run('docker', argv, { env, maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

/** The Docker socket: DOCKER_HOST, else the current context's unix endpoint. tcp and ssh are refused. */
async function resolveDockerHost(
  env: Record<string, string>,
): Promise<{ host: string | null; reason?: string }> {
  const fromEnv = testVar('DOCKER_HOST', env);
  if (fromEnv !== undefined) {
    if (!fromEnv.startsWith('unix://'))
      return { host: null, reason: `DOCKER_HOST "${fromEnv}" must be unix://` };
    return { host: fromEnv };
  }
  try {
    const endpoint = (
      await dockerArgs(null, ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'])
    ).trim();
    if (endpoint.startsWith('unix://')) return { host: endpoint };
    if (endpoint === '') return { host: null };
    return {
      host: null,
      reason: `the current docker context uses "${endpoint}", not unix://; set DOCKER_HOST`,
    };
  } catch {
    return { host: null };
  }
}

/** The Terraform binary: TERRAFORM_BIN, then the pinned 1.16.7, then PATH. The first that runs wins. */
async function resolveTerraform(
  env: Record<string, string>,
): Promise<{ bin: string; version: string } | { reason: string }> {
  const candidates = [testVar('TERRAFORM_BIN', env), PINNED_TERRAFORM, 'terraform'].filter(
    (c): c is string => c !== undefined && (c !== PINNED_TERRAFORM || existsSync(PINNED_TERRAFORM)),
  );
  let seen = '';
  for (const bin of candidates) {
    try {
      const { stdout } = await run(bin, ['version', '-json'], {
        env: {
          PATH: process.env['PATH'] ?? '',
          HOME: process.env['HOME'] ?? '',
          TF_IN_AUTOMATION: '1',
          CHECKPOINT_DISABLE: '1',
        },
      });
      const version = (JSON.parse(stdout) as { terraform_version?: string }).terraform_version ?? '';
      if (version.split('.').slice(0, 2).join('.') === TERRAFORM_MINOR) return { bin, version };
      seen = `${bin} is Terraform ${version}`;
    } catch {
      // Not runnable here: try the next candidate.
    }
  }
  return {
    reason:
      seen !== ''
        ? `${seen}, not ${TERRAFORM_MINOR}.x; set TERRAFORM_BIN to Terraform ${TERRAFORM_MINOR}`
        : `no Terraform binary found (TERRAFORM_BIN, ${PINNED_TERRAFORM}, or PATH); install Terraform ${TERRAFORM_MINOR}`,
  };
}

/** Checks Docker (reachable, `node:24-alpine` present, pulled when missing) and Terraform 1.16. */
export async function resolveDockerTestEnv(): Promise<Resolution> {
  const env = dotEnv();
  const docker = await resolveDockerHost(env);
  if (docker.reason !== undefined) return { ok: false, reason: docker.reason };
  try {
    await dockerArgs(docker.host, ['version', '--format', '{{.Server.Version}}']);
  } catch {
    return { ok: false, reason: 'the Docker daemon is not reachable; start Docker Desktop' };
  }
  try {
    await dockerArgs(docker.host, ['image', 'inspect', NODE_BASE]);
  } catch {
    await dockerArgs(docker.host, ['pull', NODE_BASE]);
  }
  const tf = await resolveTerraform(env);
  if ('reason' in tf) return { ok: false, reason: tf.reason };
  return {
    ok: true,
    env: {
      dockerHost: docker.host,
      terraformBin: tf.bin,
      terraformVersion: tf.version,
      home: process.env['HOME'] ?? '',
    },
  };
}

/**
 * Resolves the environment for a docker test. With `CF_TEST_DOCKER=1` a failure throws, so the gate fails. Without
 * it the result is null and the caller skips with the reason printed.
 */
export async function requireDockerAndTerraform(): Promise<DockerTestEnv | null> {
  const res = await resolveDockerTestEnv();
  if (res.ok) return res.env;
  if (strictDocker()) throw new Error(`docker test environment: ${res.reason}`);
  process.stderr.write(`docker tests skipped: ${res.reason}\n`);
  return null;
}

/** Python 3 is needed for the lock holder. Missing python3 fails under CF_TEST_DOCKER, skips otherwise. */
export async function requirePython3(): Promise<boolean> {
  if (process.platform === 'win32') {
    if (strictDocker()) throw new Error('the state-lock test needs POSIX locks: it cannot run on Windows');
    process.stderr.write('lock test skipped: POSIX locks are not available on Windows\n');
    return false;
  }
  try {
    await run('python3', ['-c', 'import fcntl']);
    return true;
  } catch {
    if (strictDocker()) throw new Error('python3 is required by the state-lock test; install it');
    process.stderr.write('lock test skipped: python3 is not installed\n');
    return false;
  }
}

export async function dockerRun(host: string | null, argv: string[]): Promise<string> {
  return dockerArgs(host, argv);
}

const ids = (text: string): string[] =>
  text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^[a-f0-9]{12,64}$/.test(l));

/** Containers, networks and images labelled with the given orgs (the test run's own organizations). */
export async function labelledIds(
  host: string | null,
  orgIds: readonly string[],
): Promise<{ containers: string[]; networks: string[]; images: string[] }> {
  const out = { containers: [] as string[], networks: [] as string[], images: [] as string[] };
  for (const org of orgIds) {
    const f = `label=cloudforge.org=${org}`;
    out.containers.push(...ids(await dockerArgs(host, ['ps', '-a', '-q', '--no-trunc', '--filter', f])));
    out.networks.push(...ids(await dockerArgs(host, ['network', 'ls', '-q', '--no-trunc', '--filter', f])));
    out.images.push(...ids(await dockerArgs(host, ['images', '-a', '-q', '--no-trunc', '--filter', f])));
  }
  return out;
}

/**
 * Removes what the test run created, by exact ID. Scoped by the organization label of the test's own organizations:
 * a CloudForge stack that shares the daemon is left alone. Returns the counts removed.
 */
export async function sweepScope(
  host: string | null,
  orgIds: readonly string[],
): Promise<{ containers: number; networks: number; images: number }> {
  const found = await labelledIds(host, orgIds);
  if (found.containers.length > 0) await dockerArgs(host, ['rm', '-f', ...found.containers]);
  if (found.networks.length > 0) await dockerArgs(host, ['network', 'rm', ...found.networks]);
  if (found.images.length > 0) await dockerArgs(host, ['rmi', '-f', ...found.images]);
  return {
    containers: found.containers.length,
    networks: found.networks.length,
    images: found.images.length,
  };
}

/** Count of every CloudForge-managed container and network on the daemon, for the before and after report. */
export async function managedCount(host: string | null): Promise<{ containers: number; networks: number }> {
  const f = 'label=cloudforge.managed=true';
  return {
    containers: ids(await dockerArgs(host, ['ps', '-a', '-q', '--no-trunc', '--filter', f])).length,
    networks: ids(await dockerArgs(host, ['network', 'ls', '-q', '--no-trunc', '--filter', f])).length,
  };
}
