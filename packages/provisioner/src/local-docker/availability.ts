import { runDocker } from '../build/docker-cli.js';
import { dockerEnvOf } from './observe.js';
import { checkTerraformVersion } from '../terraform/runner.js';
import type { LocalDockerSettings } from '../types.js';

/**
 * Whether the local_docker target can run now (TERRAFORM_EXECUTION section 8). Every reason says what to do
 * next, so an operator reads the fix from the failure message.
 */

/** Terraform minor version the adapter accepts (ADR-0009, TECH_STACK section 3.1). */
export const TERRAFORM_MINOR = '1.16';
const DOCKER_VERSION_TIMEOUT_MS = 15_000;

export type Availability = {
  status: 'available' | 'unavailable';
  reason: string | null;
  /** The Terraform version when the binary runs, otherwise null. */
  terraformVersion: string | null;
};

/** Returns the reason a DOCKER_HOST value is refused, or null when it is accepted. */
export function dockerHostProblem(dockerHost: string | null, platform: NodeJS.Platform): string | null {
  if (dockerHost === null) return null;
  const allowed =
    dockerHost.startsWith('unix://') || (platform === 'win32' && dockerHost.startsWith('npipe://'));
  if (allowed) return null;
  const scheme = /^([a-z]+):\/\//.exec(dockerHost)?.[1] ?? 'a non-socket value';
  return (
    `DOCKER_HOST uses ${scheme}, which local_docker refuses: the published ports bind 127.0.0.1, so ` +
    'use a local socket instead, for example DOCKER_HOST=unix:///Users/<you>/.docker/run/docker.sock ' +
    '(Docker Desktop on macOS) or unset DOCKER_HOST to use the default socket.'
  );
}

export async function checkLocalDockerAvailability(settings: LocalDockerSettings): Promise<Availability> {
  const down = (reason: string): Availability => ({ status: 'unavailable', reason, terraformVersion: null });
  if (!settings.enabled) {
    return down(
      'local_docker is disabled: set LOCAL_DOCKER_ENABLED=true in the worker environment and restart the worker.',
    );
  }

  const socket = dockerHostProblem(settings.dockerHost, process.platform);
  if (socket !== null) return down(socket);

  const tf = await checkTerraformVersion(settings.terraformBin, TERRAFORM_MINOR);
  if (tf.version === null) {
    return down(
      `Terraform was not found or did not run at TERRAFORM_BIN (${settings.terraformBin}). ` +
        `Install Terraform ${TERRAFORM_MINOR} and set TERRAFORM_BIN to its path.`,
    );
  }
  if (!tf.ok) {
    return down(
      `Terraform ${tf.version} is not ${TERRAFORM_MINOR}.x. Install Terraform ${TERRAFORM_MINOR} and set TERRAFORM_BIN to its path.`,
    );
  }

  const docker = await runDocker({
    bin: 'docker',
    argv: ['version', '--format', '{{.Server.Version}}'],
    env: dockerEnvOf(settings),
    signal: new AbortController().signal,
    timeoutMs: DOCKER_VERSION_TIMEOUT_MS,
    graceMs: 2_000,
    onLine: () => undefined,
    captureStdout: true,
  });
  if (docker.spawnFailed) {
    return down('The docker command was not found on PATH. Install Docker Desktop and start it.');
  }
  if (docker.daemonDown || docker.exitCode !== 0 || docker.interrupted !== null) {
    return down(
      'The Docker daemon is not reachable. Start Docker Desktop, or set DOCKER_HOST to the unix socket of the ' +
        'running daemon.',
    );
  }
  return { status: 'available', reason: null, terraformVersion: tf.version };
}
