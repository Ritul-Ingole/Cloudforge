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
 *
 * Stateful mode: a scenario that lists `objects` ([{ kind: 'container' | 'network', id, name, labels,
 * inspectLabels? }]) makes `ps`, `network ls`, `inspect`, `rm` and `network rm` act on that list, which is kept
 * in `statePath` so removals persist between calls. A `--filter` must be `label=<key>[=<value>]` (or `id=`, `name=`):
 * any other key is refused as the real daemon refuses it ("Invalid filter"). `inspectLabels` replaces the labels
 * that `inspect` reports, to model an object whose labels differ from what the listing matched. Without `objects`
 * the double behaves as before.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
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

const FILTER_KEYS = new Set(['label', 'id', 'name']);

const loadObjects = () =>
  typeof scenario.statePath === 'string' && existsSync(scenario.statePath)
    ? JSON.parse(readFileSync(scenario.statePath, 'utf8'))
    : structuredClone(scenario.objects);
const saveObjects = (list) => {
  if (typeof scenario.statePath === 'string') writeFileSync(scenario.statePath, JSON.stringify(list));
};

/** Ends the process once both streams are flushed. */
const finishWith = (stdout, stderr, code) => {
  if (stderr !== '') process.stderr.write(stderr);
  process.stdout.write(stdout, () => process.exit(code));
};

/** The objects every `--filter` accepts, or an error text when a filter is not valid. */
const select = (objects, kind, argv) => {
  let result = objects.filter((o) => o.kind === kind);
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] !== '--filter') continue;
    const value = argv[i + 1] ?? '';
    const eq = value.indexOf('=');
    const key = eq === -1 ? value : value.slice(0, eq);
    const rest = eq === -1 ? '' : value.slice(eq + 1);
    if (!FILTER_KEYS.has(key) || rest === '')
      return { error: `Error response from daemon: Invalid filter '${key}'\n` };
    if (key === 'label') {
      const sep = rest.indexOf('=');
      const labelKey = sep === -1 ? rest : rest.slice(0, sep);
      result = result.filter((o) =>
        sep === -1 ? labelKey in o.labels : o.labels[labelKey] === rest.slice(sep + 1),
      );
    } else if (key === 'id') result = result.filter((o) => o.id.startsWith(rest));
    else result = result.filter((o) => o.name.includes(rest));
  }
  return { objects: result };
};

const inspectJson = (o) =>
  o.kind === 'container'
    ? {
        Id: o.id,
        Name: `/${o.name}`,
        Config: { Labels: o.inspectLabels ?? o.labels },
        State: { Status: 'running' },
      }
    : { Id: o.id, Name: o.name, Labels: o.inspectLabels ?? o.labels };

/** Handles the stateful commands. Returns false for any other command, which then runs the scenario as before. */
const statefulCommand = () => {
  const objects = loadObjects();
  const sub = args[0] === 'network' ? args[1] : undefined;
  if (args[0] === 'ps' || (args[0] === 'network' && sub === 'ls')) {
    const picked = select(objects, args[0] === 'ps' ? 'container' : 'network', args);
    if (picked.error !== undefined) finishWith('', picked.error, 1);
    else finishWith(picked.objects.map((o) => `${o.id}\n`).join(''), '', 0);
    return true;
  }
  if (args[0] === 'inspect') {
    const kind = args[args.indexOf('--type') + 1];
    const ids = args.slice(args.indexOf('--type') + 2);
    const found = ids
      .map((id) => objects.find((o) => o.kind === kind && o.id === id))
      .filter((o) => o !== undefined);
    const missing = ids.filter((id) => !found.some((o) => o.id === id));
    const err = missing.map((id) => `Error: No such ${kind}: ${id}\n`).join('');
    finishWith(`${JSON.stringify(found.map(inspectJson))}\n`, err, missing.length > 0 ? 1 : 0);
    return true;
  }
  const isRm = args[0] === 'rm' || (args[0] === 'network' && sub === 'rm');
  if (isRm) {
    const kind = args[0] === 'rm' ? 'container' : 'network';
    const ids = args.slice(args[0] === 'rm' ? 1 : 2).filter((a) => !a.startsWith('-'));
    let err = '';
    let out = '';
    let list = objects;
    for (const id of ids) {
      if (list.some((o) => o.kind === kind && o.id === id)) {
        list = list.filter((o) => !(o.kind === kind && o.id === id));
        out += `${id}\n`;
      } else err += `Error response from daemon: No such ${kind}: ${id}\n`;
    }
    saveObjects(list);
    finishWith(out, err, err === '' ? 0 : 1);
    return true;
  }
  return false;
};

const stateful = Array.isArray(scenario.objects) && statefulCommand();

const runScenario = () => {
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
};
if (!stateful) runScenario();
