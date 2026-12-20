#!/usr/bin/env node
/**
 * Test double for the Terraform CLI. It is not used in production.
 *
 * Behaviour comes from the JSON scenario file named by the `--fake-scenario=<path>` argument, which comes
 * before the Terraform arguments and is removed before they are read. The provisioner tests write a small
 * wrapper script per test that passes this argument, so no variable has to reach the production allowlist. The scenario is keyed by subcommand (`version`, `init`, `validate`,
 * `plan`, `show`, `apply`, `providers`). Each entry may set:
 *   stdout / stderr     raw text written to that stream
 *   stdoutLines         N lines written to stdout, each `lineLength` characters long
 *   stdoutBytes         N bytes written to stdout
 *   exitCode            exit status (default 0)
 *   sleepMs             exit after this delay
 *   hang                keep running until killed
 *   ignoreSigint        ignore SIGINT (the runner must escalate to SIGKILL)
 *   spawnChild          start a child that ignores SIGINT and write its pid to childPidPath
 *   planContent         text written to the file named by `-out=` (plan and plan-destroy)
 *
 * `plan` and `plan-destroy` write the `-out=` file into the working directory. `apply` reads the plan file
 * named in its arguments and fails when it is missing, as Terraform does for a missing saved plan.
 *
 * Every invocation appends a JSON line to `logPath`: the argv, cwd, the full environment, and each signal
 * it receives. A plan-file read is logged as `planFile` with the file's text.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';

const scenarioArg = process.argv.find((arg) => arg.startsWith('--fake-scenario='));
if (scenarioArg === undefined) {
  process.stderr.write('fake-terraform: --fake-scenario=<path> is not set\n');
  process.exit(2);
}
const scenario = JSON.parse(readFileSync(scenarioArg.slice('--fake-scenario='.length), 'utf8'));
const args = process.argv.slice(2).filter((arg) => !arg.startsWith('--fake-scenario='));
const subcommand = args.find((arg) => !arg.startsWith('-chdir=')) ?? '';
const name = subcommand === 'providers' ? 'providers' : subcommand;
const beh = scenario[name] ?? {};

const log = (entry) => {
  if (typeof scenario.logPath === 'string') appendFileSync(scenario.logPath, `${JSON.stringify(entry)}\n`);
};

// Register the handler before logging 'start', so a test that waits for 'start' can signal safely.
process.on('SIGINT', () => {
  log({ event: 'signal', signal: 'SIGINT' });
  if (!beh.ignoreSigint) process.exit(130);
});

// Logging the environment is the point of this double. The production runner never reads it.
// eslint-disable-next-line no-restricted-properties -- test double: it reports the environment it was given
const childEnv = process.env;
log({ event: 'start', args, cwd: process.cwd(), env: childEnv });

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

let exitOverride = null;
if (name === 'plan') {
  const out = args.find((arg) => arg.startsWith('-out='));
  if (out !== undefined) writeFileSync(out.slice('-out='.length), beh.planContent ?? 'FAKE-PLAN\n');
}
if (name === 'apply') {
  const planFile = args[args.length - 1];
  if (!existsSync(planFile)) {
    process.stderr.write(`Error: Failed to read plan file: ${planFile}\n`);
    exitOverride = 1;
  } else {
    log({ event: 'planFile', planFile, content: readFileSync(planFile, 'utf8') });
  }
}

const finish = () => {
  process.exitCode = exitOverride ?? beh.exitCode ?? 0;
};

if (beh.hang === true) {
  setInterval(() => {}, 1000);
} else if (typeof beh.sleepMs === 'number' && beh.sleepMs > 0) {
  setTimeout(finish, beh.sleepMs);
} else {
  finish();
}
