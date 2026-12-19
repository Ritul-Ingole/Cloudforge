// Starts the API, the worker and the web app, prefixes their output and stops all three together.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const isWindows = process.platform === 'win32';
const apps = [
  { name: 'api', script: 'dev:api' },
  { name: 'worker', script: 'dev:worker' },
  { name: 'web', script: 'dev:web' },
];

const children = [];
let exitCode = 0;
let stopping = false;

function stopAll(signal = 'SIGTERM') {
  if (stopping) return;
  stopping = true;
  for (const child of children) if (child.exitCode === null) child.kill(signal);
}

function pipeLines(stream, name, out) {
  createInterface({ input: stream }).on('line', (line) => out.write(`[${name}] ${line}\n`));
}

for (const { name, script } of apps) {
  // argv only; the shell is needed for pnpm.cmd on Windows and nowhere else.
  const child = isWindows
    ? spawn('pnpm.cmd', [script], { stdio: ['ignore', 'pipe', 'pipe'], shell: true })
    : spawn('pnpm', [script], { stdio: ['ignore', 'pipe', 'pipe'], shell: false });
  children.push(child);
  pipeLines(child.stdout, name, process.stdout);
  pipeLines(child.stderr, name, process.stderr);
  child.on('error', (err) => {
    process.stderr.write(`[${name}] failed to start: ${err.message}\n`);
    exitCode = 1;
    stopAll();
  });
  child.on('exit', (code) => {
    if (!stopping) {
      process.stderr.write(`[${name}] exited with code ${String(code)}; stopping the others\n`);
      exitCode = code ?? 1;
    }
    stopAll();
    if (children.every((c) => c.exitCode !== null || c.signalCode !== null)) process.exit(exitCode);
  });
}

process.on('SIGINT', () => stopAll('SIGINT'));
process.on('SIGTERM', () => stopAll('SIGTERM'));
