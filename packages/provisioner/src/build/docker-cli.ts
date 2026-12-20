import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { createSecretRedactor } from '../terraform/sanitize-stream.js';

/**
 * Runs one `docker` command as a child process: argv only, the given environment only, its own process
 * group, a time limit with SIGINT then SIGKILL, and an output cap.
 *
 * @see docs/specs/BUILD_MODEL.md#3-local-executor-local_docker
 */

/** Total output bytes passed to the log. Past this, output is read and discarded, so the build never stalls. */
export const OUTPUT_CAP_BYTES = 5 * 1024 * 1024;
const MAX_LINE_CHARS = 2000;
const MAX_PARTIAL_CHARS = 64 * 1024;
const CAPTURE_MAX_BYTES = 64 * 1024;
/** Lower-case text the Docker CLI prints when the daemon cannot be reached. */
const DAEMON_DOWN = ['failed to connect to the docker api', 'cannot connect to the docker daemon'];

export type DockerRunOptions = {
  bin: string;
  argv: string[];
  env: Record<string, string>;
  signal: AbortSignal;
  timeoutMs: number;
  graceMs: number;
  onLine(line: string): void;
  /** Keep stdout (up to 64 KiB) instead of only logging it. For `image inspect` and `images`. */
  captureStdout?: boolean;
};

export type DockerRunResult = {
  /** -1 when the process was killed by a signal or did not start. */
  exitCode: number;
  spawnFailed: boolean;
  interrupted: 'timeout' | 'cancel' | null;
  stdout: string;
  /** Bytes received on both streams, including output past the cap. */
  logBytes: number;
  capped: boolean;
  daemonDown: boolean;
  durationMs: number;
};

export async function runDocker(opts: DockerRunOptions): Promise<DockerRunResult> {
  const started = Date.now();
  const redact = createSecretRedactor([]);
  const child = spawn(opts.bin, opts.argv, {
    cwd: '/',
    env: opts.env,
    shell: false,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const state: {
    interrupted: 'timeout' | 'cancel' | null;
    capped: boolean;
    daemonDown: boolean;
    spawnFailed: boolean;
    logBytes: number;
    killTimer?: NodeJS.Timeout;
  } = { interrupted: null, capped: false, daemonDown: false, spawnFailed: false, logBytes: 0 };

  const signalGroup = (sig: NodeJS.Signals): void => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, sig);
    } catch {
      // The group is already gone.
    }
  };
  const interrupt = (reason: 'timeout' | 'cancel'): void => {
    if (state.interrupted !== null) return;
    state.interrupted = reason;
    signalGroup('SIGINT');
    state.killTimer = setTimeout(() => {
      signalGroup('SIGKILL');
    }, opts.graceMs);
  };
  const onCancel = (): void => {
    interrupt('cancel');
  };
  const timer = setTimeout(() => {
    interrupt('timeout');
  }, opts.timeoutMs);
  if (opts.signal.aborted) onCancel();
  else opts.signal.addEventListener('abort', onCancel, { once: true });

  const captured: Buffer[] = [];
  let capturedBytes = 0;
  const pending = { stdout: '', stderr: '' };
  const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };

  const emit = (raw: string): void => {
    const safe = redact(raw);
    const lower = safe.toLowerCase();
    if (DAEMON_DOWN.some((marker) => lower.includes(marker))) state.daemonDown = true;
    opts.onLine(safe.length > MAX_LINE_CHARS ? safe.slice(0, MAX_LINE_CHARS) : safe);
  };

  const onChunk = (stream: 'stdout' | 'stderr', chunk: Buffer): void => {
    state.logBytes += chunk.length;
    if (opts.captureStdout === true && stream === 'stdout') {
      if (capturedBytes < CAPTURE_MAX_BYTES) {
        captured.push(chunk);
        capturedBytes += chunk.length;
      }
    }
    if (state.logBytes > OUTPUT_CAP_BYTES) {
      if (!state.capped) {
        state.capped = true;
        opts.onLine(`[output truncated after ${String(OUTPUT_CAP_BYTES)} bytes]`);
      }
      return; // Keep reading so the pipe drains, but keep nothing.
    }
    if (opts.captureStdout === true && stream === 'stdout') return;
    pending[stream] += decoders[stream].write(chunk);
    let newline = pending[stream].indexOf('\n');
    while (newline !== -1) {
      emit(pending[stream].slice(0, newline).replace(/\r$/, ''));
      pending[stream] = pending[stream].slice(newline + 1);
      newline = pending[stream].indexOf('\n');
    }
    if (pending[stream].length > MAX_PARTIAL_CHARS) {
      emit(pending[stream].slice(0, MAX_PARTIAL_CHARS));
      pending[stream] = pending[stream].slice(MAX_PARTIAL_CHARS);
    }
  };

  child.stdout.on('data', (chunk: Buffer) => {
    onChunk('stdout', chunk);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    onChunk('stderr', chunk);
  });

  const finished = await new Promise<number | null>((resolve) => {
    child.once('error', () => {
      state.spawnFailed = true;
      resolve(null);
    });
    child.once('close', (code) => {
      resolve(code);
    });
  });

  clearTimeout(timer);
  if (state.killTimer !== undefined) clearTimeout(state.killTimer);
  opts.signal.removeEventListener('abort', onCancel);
  for (const stream of ['stdout', 'stderr'] as const) {
    pending[stream] += decoders[stream].end();
    if (pending[stream].length > 0 && !state.capped) emit(pending[stream].replace(/\r$/, ''));
    pending[stream] = '';
  }

  return {
    exitCode: finished ?? -1,
    spawnFailed: state.spawnFailed,
    interrupted: state.interrupted,
    stdout: Buffer.concat(captured).toString('utf8'),
    logBytes: state.logBytes,
    capped: state.capped,
    daemonDown: state.daemonDown,
    durationMs: Date.now() - started,
  };
}
