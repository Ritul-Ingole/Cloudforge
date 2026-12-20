import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TerraformEnv } from '../../src/index.js';

const FAKE_TERRAFORM = fileURLToPath(new URL('../../../test-utils/src/fake-terraform.mjs', import.meta.url));

export type FakeCall = {
  event: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  signal?: string;
};

export type FakeTerraform = {
  dir: string;
  workdir: string;
  /** Executable wrapper: pass as `bin`. */
  bin: string;
  calls(): FakeCall[];
  signals(): string[];
};

/**
 * Writes a wrapper script that runs the fake CLI with one scenario. `build` receives the scratch directory,
 * so a scenario can name files inside it. The wrapper runs through `env -u`, which clears the variables the
 * shell adds, so the child sees exactly what the runner passed.
 */
export function makeFakeTerraform(build: (dir: string) => Record<string, unknown>): FakeTerraform {
  const dir = mkdtempSync(join(tmpdir(), 'cf-tf-'));
  const workdir = join(dir, 'work with $HOME space');
  mkdirSync(workdir, { recursive: true });
  const logPath = join(dir, 'calls.log');
  const scenarioPath = join(dir, 'scenario.json');
  writeFileSync(scenarioPath, JSON.stringify({ ...build(dir), logPath }));
  const bin = join(dir, 'terraform');
  writeFileSync(
    bin,
    `#!/bin/sh\nexec /usr/bin/env -u PWD -u SHLVL -u OLDPWD -u _ '${process.execPath}' '${FAKE_TERRAFORM}' '--fake-scenario=${scenarioPath}' "$@"\n`,
    { mode: 0o755 },
  );
  const read = (): FakeCall[] =>
    !existsSync(logPath)
      ? []
      : readFileSync(logPath, 'utf8')
          .split('\n')
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line) as FakeCall);
  return {
    dir,
    workdir,
    bin,
    calls: read,
    signals: () =>
      read()
        .filter((entry) => entry.event === 'signal')
        .map((entry) => String(entry.signal)),
  };
}

/** Resolves once the fake has registered its signal handler and logged its start. */
export async function waitForStart(f: FakeTerraform, timeoutMs = 5000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!f.calls().some((c) => c.event === 'start')) {
    if (Date.now() > until) throw new Error('fake terraform did not start');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export const LOCAL_ENV: TerraformEnv = {
  kind: 'local_docker',
  pluginCacheDir: '/tmp/cf-plugin-cache',
  dockerHost: 'unix:///var/run/docker.sock',
};

export const AWS_SECRETS = {
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG',
  sessionToken: 'FQoGZXIvYXdzEXAMPLETOKEN',
};

export const AWS_ENV: TerraformEnv = {
  kind: 'aws',
  pluginCacheDir: '/tmp/cf-plugin-cache',
  aws: { ...AWS_SECRETS, region: 'ap-south-1' },
};

export function collectLines(): {
  lines: Array<{ line: string; stream: 'stdout' | 'stderr' }>;
  onLine: (line: string, stream: 'stdout' | 'stderr') => void;
} {
  const lines: Array<{ line: string; stream: 'stdout' | 'stderr' }> = [];
  return { lines, onLine: (line, stream) => lines.push({ line, stream }) };
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
