import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { checkTerraformVersion, runTerraform } from '../../src/index.js';
import { MAX_LINES_PER_ATTEMPT, MAX_LINE_CHARS } from '../../src/terraform/sanitize-stream.js';
import {
  AWS_ENV,
  AWS_SECRETS,
  LOCAL_ENV,
  collectLines,
  isProcessAlive,
  makeFakeTerraform,
  waitForStart,
  type FakeTerraform,
} from './helpers.js';

const noSignal = () => new AbortController().signal;

const ALLOWED_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'TF_IN_AUTOMATION',
  'TF_INPUT',
  'CHECKPOINT_DISABLE',
  'TF_PLUGIN_CACHE_DIR',
  'DOCKER_HOST',
  'TF_VAR_cf_secrets',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_REGION',
  // macOS CoreFoundation adds this when node starts. The runner does not set it.
  '__CF_USER_TEXT_ENCODING',
]);

async function waitDead(pid: number, ms = 3000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (!isProcessAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !isProcessAlive(pid);
}

const cleanups: FakeTerraform[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
});
afterAll(() => {
  for (const f of cleanups) rmSync(f.dir, { recursive: true, force: true });
});

function fake(build: Parameters<typeof makeFakeTerraform>[0]): FakeTerraform {
  const f = makeFakeTerraform(build);
  cleanups.push(f);
  return f;
}

describe('runTerraform', () => {
  it('T-TF-01 passes a workdir with spaces and shell characters as one argument, without a shell', async () => {
    const f = fake(() => ({ apply: {} }));
    await runTerraform('apply-plan', {
      workdir: f.workdir,
      env: LOCAL_ENV,
      signal: noSignal(),
      onLine: () => undefined,
      bin: f.bin,
    });
    const call = f.calls().find((c) => c.event === 'start');
    expect(call?.args).toContain(`-chdir=${f.workdir}`);
    expect(f.workdir).toContain('$HOME');
  });

  it('T-TF-01 gives the child only allowlisted variables and never TF_LOG or stray parent variables', async () => {
    vi.stubEnv('CF_STRAY_VARIABLE', 'leak');
    vi.stubEnv('TF_LOG', 'TRACE');
    vi.stubEnv('HOME', '/Users/someone-else');
    const f = fake(() => ({ plan: {} }));
    await runTerraform('plan', {
      workdir: f.workdir,
      env: LOCAL_ENV,
      signal: noSignal(),
      onLine: () => undefined,
      bin: f.bin,
    });
    const env = f.calls().find((c) => c.event === 'start')?.env ?? {};
    for (const key of Object.keys(env)) expect(ALLOWED_ENV_KEYS.has(key), key).toBe(true);
    expect(env).not.toHaveProperty('CF_STRAY_VARIABLE');
    expect(env).not.toHaveProperty('TF_LOG');
    expect(env.HOME).toBe(join(f.workdir, '.home'));
    expect(env.DOCKER_HOST).toBe('unix:///var/run/docker.sock');
  });

  it('T-TF-01 passes the AWS credentials to the child for aws targets only', async () => {
    const f = fake(() => ({ plan: {} }));
    await runTerraform('plan', {
      workdir: f.workdir,
      env: AWS_ENV,
      signal: noSignal(),
      onLine: () => undefined,
      bin: f.bin,
    });
    const env = f.calls().find((c) => c.event === 'start')?.env ?? {};
    expect(env.AWS_ACCESS_KEY_ID).toBe(AWS_SECRETS.accessKeyId);
    expect(env).not.toHaveProperty('DOCKER_HOST');
  });

  it('T-TF-01 sends secrets JSON to plan, plan-destroy and apply-plan, never to init', async () => {
    const f = fake(() => ({ init: {}, plan: {}, apply: {} }));
    const env = { ...LOCAL_ENV, secretsJson: '{"db":"v"}' };
    await runTerraform('init', {
      workdir: f.workdir,
      env,
      signal: noSignal(),
      onLine: () => undefined,
      bin: f.bin,
    });
    await runTerraform('plan', {
      workdir: f.workdir,
      env,
      signal: noSignal(),
      onLine: () => undefined,
      bin: f.bin,
    });
    await runTerraform('plan-destroy', {
      workdir: f.workdir,
      env,
      signal: noSignal(),
      onLine: () => undefined,
      bin: f.bin,
    });
    await runTerraform('apply-plan', {
      workdir: f.workdir,
      env,
      signal: noSignal(),
      onLine: () => undefined,
      bin: f.bin,
    });
    const starts = f.calls().filter((c) => c.event === 'start');
    expect(starts[0]?.env).not.toHaveProperty('TF_VAR_cf_secrets');
    expect(starts[1]?.env?.TF_VAR_cf_secrets).toBe('{"db":"v"}');
    expect(starts[2]?.env?.TF_VAR_cf_secrets).toBe('{"db":"v"}');
    expect(starts[3]?.env?.TF_VAR_cf_secrets).toBe('{"db":"v"}');
  });

  it('T-TF-01 redacts secret values in every streamed line and in the stderr tail', async () => {
    const f = fake(() => ({
      apply: {
        stderr: [
          `Error: secret value ${AWS_SECRETS.secretAccessKey} was rejected`,
          'token=abc123 password=hunter2',
          'postgres://app:s3cret@db:5432/x',
          `key ${AWS_SECRETS.accessKeyId}`,
        ].join('\n'),
        exitCode: 1,
      },
    }));
    const { lines, onLine } = collectLines();
    const result = await runTerraform('apply-plan', {
      workdir: f.workdir,
      env: AWS_ENV,
      signal: noSignal(),
      onLine,
      bin: f.bin,
    });
    const text = lines.map((l) => l.line).join('\n') + result.stderrTail.join('\n');
    for (const secret of [
      AWS_SECRETS.secretAccessKey,
      AWS_SECRETS.accessKeyId,
      'hunter2',
      's3cret',
      'abc123',
    ]) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain('[REDACTED]');
  });

  it('T-TF-01 never streams show-plan stdout and returns it only to the caller', async () => {
    const planJson = JSON.stringify({ format_version: '1.2', resource_changes: [] });
    const f = fake(() => ({ show: { stdout: planJson } }));
    const { lines, onLine } = collectLines();
    const result = await runTerraform('show-plan', {
      workdir: f.workdir,
      env: LOCAL_ENV,
      signal: noSignal(),
      onLine,
      bin: f.bin,
    });
    expect(result.stdout).toBe(planJson);
    expect(result.failure).toBeNull();
    expect(lines.filter((l) => l.stream === 'stdout')).toHaveLength(0);
  });

  it('T-TF-01 fails show-plan above 50 MiB and returns no stdout', async () => {
    const f = fake(() => ({ show: { stdoutBytes: 51 * 1024 * 1024 } }));
    const result = await runTerraform('show-plan', {
      workdir: f.workdir,
      env: LOCAL_ENV,
      signal: noSignal(),
      onLine: () => undefined,
      bin: f.bin,
    });
    expect(result.failure).toBe('TF_PLAN_FAILED');
    expect(result.stdout).toBe('');
  });

  it('T-TF-01 caps a run at 5,000 lines and cuts each line at 2,000 characters', async () => {
    const f = fake(() => ({
      apply: { stdoutLines: MAX_LINES_PER_ATTEMPT + 200, lineLength: 3000, exitCode: 0 },
    }));
    const { lines, onLine } = collectLines();
    await runTerraform('apply-plan', {
      workdir: f.workdir,
      env: LOCAL_ENV,
      signal: noSignal(),
      onLine,
      bin: f.bin,
    });
    expect(lines).toHaveLength(MAX_LINES_PER_ATTEMPT + 1);
    expect(lines[0]?.line).toHaveLength(MAX_LINE_CHARS);
    expect(lines[lines.length - 1]?.line).toMatch(/^\[output truncated/);
  });

  it('T-TF-01 times out with SIGINT, escalates to SIGKILL, and kills the child processes too', async () => {
    const f = fake((dir) => ({
      plan: { hang: true, ignoreSigint: true, spawnChild: true, childPidPath: join(dir, 'child.pid') },
    }));
    const started = Date.now();
    const result = await runTerraform('plan', {
      workdir: f.workdir,
      env: LOCAL_ENV,
      signal: noSignal(),
      onLine: () => undefined,
      bin: f.bin,
      timeoutMs: 1500,
      graceMs: 300,
    });
    expect(result.interrupted).toBe('timeout');
    expect(result.failure).toBe('TF_TIMEOUT');
    expect(f.signals()).toEqual(['SIGINT']);
    expect(Date.now() - started).toBeLessThan(5000);
    const childPid = Number(readFileSync(join(f.dir, 'child.pid'), 'utf8'));
    expect(await waitDead(childPid)).toBe(true);
  });

  it('T-TF-01 sends SIGINT to a plan that is cancelled', async () => {
    const f = fake(() => ({ plan: { sleepMs: 10_000 } }));
    const controller = new AbortController();
    const run = runTerraform('plan', {
      workdir: f.workdir,
      env: LOCAL_ENV,
      signal: controller.signal,
      onLine: () => undefined,
      bin: f.bin,
    });
    await waitForStart(f);
    controller.abort();
    const result = await run;
    expect(result.interrupted).toBe('cancel');
    expect(result.failure).toBeNull();
    expect(f.signals()).toEqual(['SIGINT']);
  });

  it('T-TF-01 never signals apply-plan on cancel and lets it finish', async () => {
    const f = fake(() => ({ apply: { sleepMs: 500, exitCode: 0 } }));
    // The fake reads the saved plan, as Terraform does: a plan file must exist.
    writeFileSync(join(f.workdir, 'tfplan'), 'saved plan\n');
    const controller = new AbortController();
    const run = runTerraform('apply-plan', {
      workdir: f.workdir,
      env: LOCAL_ENV,
      signal: controller.signal,
      onLine: () => undefined,
      bin: f.bin,
    });
    await waitForStart(f);
    controller.abort();
    const result = await run;
    expect(result.exitCode).toBe(0);
    expect(result.interrupted).toBeNull();
    expect(result.failure).toBeNull();
    expect(f.signals()).toEqual([]);
  });

  it('T-TF-01 signals apply-plan on forced shutdown and reports the outcome as unknown', async () => {
    const f = fake(() => ({ apply: { hang: true } }));
    const forced = new AbortController();
    const run = runTerraform('apply-plan', {
      workdir: f.workdir,
      env: LOCAL_ENV,
      signal: noSignal(),
      forceShutdown: forced.signal,
      onLine: () => undefined,
      bin: f.bin,
    });
    await waitForStart(f);
    forced.abort();
    const result = await run;
    expect(result.interrupted).toBe('forced');
    expect(result.failure).toBe('TF_OUTCOME_UNKNOWN');
    expect(f.signals()).toEqual(['SIGINT']);
  });
});

describe('checkTerraformVersion', () => {
  it('T-TF-01 accepts a version on the pinned minor line and reports it', async () => {
    const f = fake(() => ({ version: { stdout: '{"terraform_version":"1.16.7"}' } }));
    await expect(checkTerraformVersion(f.bin, '1.16')).resolves.toEqual({ ok: true, version: '1.16.7' });
  });

  it('T-TF-01 rejects a version outside the pinned minor line', async () => {
    const f = fake(() => ({ version: { stdout: '{"terraform_version":"1.17.3"}' } }));
    await expect(checkTerraformVersion(f.bin, '1.16')).resolves.toEqual({ ok: false, version: '1.17.3' });
  });

  it('T-TF-01 returns unavailable for invalid output, a failing exit or a missing binary', async () => {
    const bad = fake(() => ({ version: { stdout: 'not json' } }));
    await expect(checkTerraformVersion(bad.bin, '1.16')).resolves.toEqual({ ok: false, version: null });
    const failing = fake(() => ({ version: { exitCode: 1 } }));
    await expect(checkTerraformVersion(failing.bin, '1.16')).resolves.toEqual({ ok: false, version: null });
    await expect(checkTerraformVersion('/nonexistent/terraform', '1.16')).resolves.toEqual({
      ok: false,
      version: null,
    });
  });
});
