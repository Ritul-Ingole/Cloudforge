#!/usr/bin/env node
/**
 * Test double for the Docker CLI. It is not used in production.
 *
 * The scenario file is named by `--fake-scenario=<path>`, which comes before the Docker arguments and is
 * removed before they are read. The scenario is keyed by the first Docker argument (`build`, `image`,
 * `pull`). Each entry may set: stdout, stderr (raw text), stdoutLines and lineLength, stdoutBytes, exitCode,
 * sleepMs, hang, ignoreSigint, spawnChild, childPidPath, and iid (written to the file named by --iidfile).
 *
 * Every run appends one JSON line to `logPath`: the argv, the full environment, and each SIGINT received.
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';

const scenarioArg = process.argv.find((arg) => arg.startsWith('--fake-scenario='));
if (scenarioArg === undefined) {
  process.stderr.write('fake-docker: --fake-scenario=<path> is not set\n');
  process.exit(2);
}
const scenario = JSON.parse(readFileSync(scenarioArg.slice('--fake-scenario='.length), 'utf8'));
const args = process.argv.slice(2).filter((arg) => !arg.startsWith('--fake-scenario='));
const name = args[0] ?? '';
const beh = scenario[name] ?? {};

const log = (entry) => {
  if (typeof scenario.logPath === 'string') appendFileSync(scenario.logPath, `${JSON.stringify(entry)}\n`);
};

// Register the handler before logging the start, so a test can signal once it sees the start entry.
process.on('SIGINT', () => {
  log({ event: 'signal', signal: 'SIGINT' });
  if (!beh.ignoreSigint) process.exit(130);
});

// Logging the environment is the point of this double. The production runner never reads it.
// eslint-disable-next-line no-restricted-properties -- test double: it reports the environment it was given
const childEnv = process.env;
log({ event: 'start', args, cwd: process.cwd(), env: childEnv });

const iidIndex = args.indexOf('--iidfile');
if (iidIndex !== -1 && typeof beh.iid === 'string') writeFileSync(args[iidIndex + 1], `${beh.iid}\n`);

if (beh.spawnChild === true) {
  const child = spawn(
    process.execPath,
    ['-e', "process.on('SIGINT', () => {}); setInterval(() => {}, 1000);"],
    { stdio: 'inherit' },
  );
  if (typeof beh.childPidPath === 'string') writeFileSync(beh.childPidPath, String(child.pid));
}

if (typeof beh.stdout === 'string') process.stdout.write(beh.stdout);
if (typeof beh.stderr === 'string') process.stderr.write(beh.stderr);
if (typeof beh.stdoutLines === 'number') {
  const line = 'x'.repeat(beh.lineLength ?? 10);
  process.stdout.write(`${Array.from({ length: beh.stdoutLines }, () => line).join('\n')}\n`);
}
if (typeof beh.stdoutBytes === 'number') process.stdout.write('a'.repeat(beh.stdoutBytes));

const finish = () => {
  process.exitCode = beh.exitCode ?? 0;
};
if (beh.hang === true) {
  setInterval(() => {}, 1000);
} else if (typeof beh.sleepMs === 'number' && beh.sleepMs > 0) {
  setTimeout(finish, beh.sleepMs);
} else {
  finish();
}
