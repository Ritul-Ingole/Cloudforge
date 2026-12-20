import { spawn, type ChildProcess } from 'node:child_process';
import { tmpdir } from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import type { FailureCode } from '@cloudforge/contracts';
import { APPLY_TIMEOUT_AWS_MS, assertPlanFile, specFor, type TerraformCommand } from './commands.js';
import {
  buildTerraformEnv,
  DEFAULT_TERRAFORM_PATH,
  secretsAllowedFor,
  secretValuesOf,
  type TerraformEnv,
} from './env.js';
import { mapFailure } from './errors.js';
import { createLineBudget, createLineStream, createSecretRedactor } from './sanitize-stream.js';

/**
 * Runs one allowlisted Terraform command as a child process (TERRAFORM_EXECUTION section 7).
 *
 * @see docs/specs/TERRAFORM_EXECUTION.md#7-process-execution-terraform-runner
 */

export type TerraformRunOptions = {
  workdir: string;
  env: TerraformEnv;
  /** Cancellation. Only plan commands act on it (SIGINT). */
  signal: AbortSignal;
  /** Receives redacted, capped lines. Never receives `show-plan` or `version` stdout. */
  onLine(line: string, stream: 'stdout' | 'stderr'): void;
  timeoutMs?: number;
  /** Executable to run; the worker passes TERRAFORM_BIN here. Defaults to `terraform` on PATH. */
  bin?: string;
  /** Saved plan file name inside workdir, for `show-plan` and `apply-plan`. Defaults to `tfplan`. */
  planFile?: string;
  /** Selects TF_DESTROY_FAILED over TF_APPLY_FAILED for `apply-plan`. Defaults to `apply`. */
  operation?: 'apply' | 'destroy';
  /** Forced shutdown. For every command it sends SIGINT, then SIGKILL after the grace period. */
  forceShutdown?: AbortSignal;
  /** SIGINT-to-SIGKILL grace period. Defaults to 30 s. */
  graceMs?: number;
};

export type TerraformRunResult = {
  /** -1 when the process was killed by a signal or did not start. */
  exitCode: number;
  signal: NodeJS.Signals | null;
  /** Filled for `version` and `show-plan` only. Empty when the output hit the 50 MiB cap. */
  stdout: string;
  /** The last 50 stderr lines, redacted. */
  stderrTail: string[];
  durationMs: number;
  /** Null on success. A cancelled plan returns null here; check `interrupted`. */
  failure: FailureCode | null;
  interrupted: 'cancel' | 'timeout' | 'forced' | null;
};

export const MAX_CAPTURED_STDOUT_BYTES = 50 * 1024 * 1024;
export const STDERR_TAIL_LINES = 50;
export const DEFAULT_GRACE_MS = 30_000;
const DEFAULT_PLAN_FILE = 'tfplan';
const DEFAULT_BIN = 'terraform';
const VERSION_TIMEOUT_MS = 10_000;

export async function runTerraform(
  cmd: TerraformCommand,
  opts: TerraformRunOptions,
): Promise<TerraformRunResult> {
  const spec = specFor(cmd);
  const planFile = opts.planFile ?? DEFAULT_PLAN_FILE;
  assertPlanFile(planFile);
  const argv = spec.argv(opts.workdir, planFile);
  const childEnv = buildTerraformEnv(
    opts.workdir,
    secretsAllowedFor(cmd) ? opts.env : withoutSecrets(opts.env),
  );
  const timeoutMs =
    opts.timeoutMs ??
    (cmd === 'apply-plan' && opts.env.kind === 'aws' ? APPLY_TIMEOUT_AWS_MS : spec.timeoutMs);
  const graceMs = opts.graceMs ?? DEFAULT_GRACE_MS;
  const redact = createSecretRedactor(secretValuesOf(opts.env));
  const started = Date.now();

  // detached: the child leads its own process group, so SIGINT and SIGKILL reach everything it spawned.
  const child = spawn(opts.bin ?? DEFAULT_BIN, argv, {
    cwd: opts.workdir,
    env: childEnv,
    shell: false,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  type Interrupt = 'cancel' | 'timeout' | 'forced';
  // Closures set these flags, so they live on an object. A plain `let` would narrow to its initial value.
  const state: {
    interrupted: Interrupt | null;
    capped: boolean;
    spawnFailed: boolean;
    killTimer?: NodeJS.Timeout;
  } = {
    interrupted: null,
    capped: false,
    spawnFailed: false,
  };

  const signalGroup = (sig: NodeJS.Signals): void => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, sig);
    } catch {
      // The group is already gone.
    }
  };

  const interrupt = (reason: Interrupt): void => {
    if (state.interrupted !== null) return;
    state.interrupted = reason;
    signalGroup('SIGINT');
    state.killTimer = setTimeout(() => {
      signalGroup('SIGKILL');
    }, graceMs);
  };

  const onCancel = (): void => {
    if (spec.cancellable) interrupt('cancel');
  };
  const onForce = (): void => {
    interrupt('forced');
  };

  const timer = setTimeout(() => {
    interrupt('timeout');
  }, timeoutMs);
  if (opts.signal.aborted) onCancel();
  else opts.signal.addEventListener('abort', onCancel, { once: true });
  if (opts.forceShutdown !== undefined) {
    if (opts.forceShutdown.aborted) onForce();
    else opts.forceShutdown.addEventListener('abort', onForce, { once: true });
  }

  const budget = createLineBudget();
  const stderrTail: string[] = [];
  const markers = { lockHeld: false, stalePlan: false };
  const observeStderr = (line: string): void => {
    if (line.includes('Error acquiring the state lock')) markers.lockHeld = true;
    if (line.includes('Saved plan is stale')) markers.stalePlan = true;
    stderrTail.push(line);
    if (stderrTail.length > STDERR_TAIL_LINES) stderrTail.shift();
  };
  const stdoutStream = createLineStream(redact, budget, (line) => {
    opts.onLine(line, 'stdout');
  });
  const stderrStream = createLineStream(
    redact,
    budget,
    (line) => {
      opts.onLine(line, 'stderr');
    },
    observeStderr,
  );
  const stdoutDecoder = new StringDecoder('utf8');
  const stderrDecoder = new StringDecoder('utf8');

  const captured: Buffer[] = [];
  let capturedBytes = 0;
  child.stdout.on('data', (chunk: Buffer) => {
    if (!spec.capturesStdout) {
      stdoutStream.push(stdoutDecoder.write(chunk));
      return;
    }
    capturedBytes += chunk.length;
    if (capturedBytes > MAX_CAPTURED_STDOUT_BYTES) {
      if (!state.capped) {
        state.capped = true;
        signalGroup('SIGKILL');
      }
      return;
    }
    captured.push(chunk);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderrStream.push(stderrDecoder.write(chunk));
  });

  const finished = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('error', () => {
      state.spawnFailed = true;
      resolve({ code: null, signal: null });
    });
    child.once('close', (code, signal) => {
      resolve({ code, signal });
    });
  });

  clearTimeout(timer);
  if (state.killTimer !== undefined) clearTimeout(state.killTimer);
  opts.signal.removeEventListener('abort', onCancel);
  opts.forceShutdown?.removeEventListener('abort', onForce);
  stdoutStream.push(stdoutDecoder.end());
  stdoutStream.end();
  stderrStream.push(stderrDecoder.end());
  stderrStream.end();

  const exitCode = finished.code ?? -1;
  let failure: FailureCode | null;
  const interrupted = state.interrupted;
  if (state.capped) failure = 'TF_PLAN_FAILED';
  else if (interrupted === 'cancel') failure = null;
  else if (interrupted === 'forced' && cmd === 'apply-plan') failure = 'TF_OUTCOME_UNKNOWN';
  else
    failure = mapFailure({
      command: cmd,
      operation: opts.operation ?? 'apply',
      exitCode: state.spawnFailed ? -1 : exitCode,
      timedOut: interrupted === 'timeout',
      lockHeld: markers.lockHeld,
      stalePlan: markers.stalePlan,
    });

  return {
    exitCode,
    signal: finished.signal,
    stdout: spec.capturesStdout && !state.capped ? Buffer.concat(captured).toString('utf8') : '',
    stderrTail: [...stderrTail],
    durationMs: Date.now() - started,
    failure,
    interrupted,
  };
}

/** The `version` check at worker start. It never throws: a missing binary or bad output gives `ok: false`. */
export async function checkTerraformVersion(
  bin: string,
  expectedMinor: string,
): Promise<{ ok: boolean; version: string | null }> {
  const unavailable = { ok: false, version: null };
  return new Promise((resolve) => {
    const state: { settled: boolean; timer?: NodeJS.Timeout } = { settled: false };
    const finish = (result: { ok: boolean; version: string | null }): void => {
      if (state.settled) return;
      state.settled = true;
      if (state.timer !== undefined) clearTimeout(state.timer);
      resolve(result);
    };

    let child: ChildProcess;
    try {
      child = spawn(bin, ['version', '-json'], {
        shell: false,
        detached: true,
        env: { PATH: DEFAULT_TERRAFORM_PATH, HOME: tmpdir(), TF_IN_AUTOMATION: '1', CHECKPOINT_DISABLE: '1' },
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      finish(unavailable);
      return;
    }

    state.timer = setTimeout(() => {
      killGroup(child, 'SIGKILL');
      finish(unavailable);
    }, VERSION_TIMEOUT_MS);

    let out = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      if (out.length < 64 * 1024) out += chunk.toString('utf8');
    });
    child.on('error', () => {
      finish(unavailable);
    });
    child.on('close', (code) => {
      if (code !== 0) {
        finish(unavailable);
        return;
      }
      try {
        const parsed = JSON.parse(out) as { terraform_version?: unknown };
        if (typeof parsed.terraform_version !== 'string') {
          finish(unavailable);
          return;
        }
        const version = parsed.terraform_version;
        finish({ ok: version.split('.').slice(0, 2).join('.') === expectedMinor, version });
      } catch {
        finish(unavailable);
      }
    });
  });
}

function withoutSecrets(env: TerraformEnv): TerraformEnv {
  const copy = { ...env };
  delete copy.secretsJson;
  return copy;
}

function killGroup(child: ChildProcess, sig: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, sig);
  } catch {
    // The group is already gone.
  }
}
