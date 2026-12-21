#!/usr/bin/env node
/**
 * Scripted demo of the environment lifecycle on a running local stack (CF-067, M9).
 *
 * Per run: analysis of project `notes` (seeded with `pnpm db:seed -- --demo`), spec from that analysis,
 * spec target set to the chosen target, environment, plan (prepare), approval with applyImmediately,
 * wait for `ready`, delete, wait for `deleted`.
 *
 * Timing: time to ready is the server-side span from the apply operation's `createdAt` to its `finishedAt`,
 * and the environment must reach `ready` (polled every 500 ms). Delete time is the destroy operation's
 * `createdAt` to `finishedAt`, with the same `deleted` check. When a server timestamp is missing, the script
 * uses its own clock at the 500 ms poll, which is a bound on the real value, not a measurement.
 *
 * Output: stdout carries only JSON lines, one per run, then one summary line when every run succeeded.
 * Progress and diagnostics go to stderr. The script never prints cookies or tokens. It never deletes an
 * environment after a failure; it prints the environment id so the owner can delete it.
 *
 * Usage: node scripts/demo-local.mjs [--target simulated|local-docker] [--repeat n]
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const POLL_MS = 500;
const LOGIN_EMAIL = 'alice@acme.test';
const ORG_SLUG = 'acme';
const PROJECT_SLUG = 'notes';
const TARGETS = {
  simulated: { seedName: 'sim', kind: 'simulated', deadlineMs: 3 * 60_000 },
  'local-docker': { seedName: 'local', kind: 'local_docker', deadlineMs: 20 * 60_000 },
};
const TERMINAL_OPERATION = new Set(['succeeded', 'failed', 'cancelled', 'outcome_unknown']);
const BAD_ENVIRONMENT = new Set(['failed', 'degraded', 'needs_intervention']);
const BAD_PLAN = new Set(['rejected', 'failed', 'superseded', 'expired', 'cancelled']);

class DemoError extends Error {
  constructor(outcome, message, envId = null) {
    super(message);
    this.outcome = outcome;
    this.envId = envId;
  }
}

const log = (msg) => process.stderr.write(`${new Date().toISOString()} ${msg}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Reads one key from .env without printing the file. Process env wins. */
function setting(key, fallback) {
  if (process.env[key]) return process.env[key];
  try {
    const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.env');
    const line = readFileSync(file, 'utf8')
      .split('\n')
      .find((l) => l.startsWith(`${key}=`));
    if (line) return line.slice(key.length + 1).replace(/^["']|["']$/g, '');
  } catch {
    // No .env file: use the fallback.
  }
  return fallback;
}

const API = setting('API_PUBLIC_URL', 'http://localhost:4000').replace(/\/$/, '');
const WEB_ORIGIN = setting('WEB_ORIGIN', 'http://localhost:3000');

function parseArgs(argv) {
  let target = 'simulated';
  let repeat = 1;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--target') target = argv[++i];
    else if (arg === '--repeat') repeat = Number(argv[++i]);
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!(target in TARGETS)) throw new Error('--target must be simulated or local-docker');
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > 20) throw new Error('--repeat must be 1 to 20');
  return { target, repeat };
}

/** Holds the dev session. Cookie and CSRF token stay in memory and are never logged. */
const session = { cookie: null, csrf: null, orgId: null };

async function call(method, urlPath, body, { expect = [200] } = {}) {
  const headers = { accept: 'application/json', origin: WEB_ORIGIN };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (session.cookie) headers.cookie = session.cookie;
  if (session.csrf && method !== 'GET') headers['x-csrf-token'] = session.csrf;
  const res = await fetch(`${API}${urlPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!expect.includes(res.status)) {
    const code = json?.error?.code ?? `HTTP_${res.status}`;
    const message = json?.error?.message ?? 'request failed';
    const err = new Error(`${method} ${urlPath} -> ${res.status} ${code}: ${message}`);
    err.code = code;
    throw err;
  }
  return json;
}

async function login() {
  const res = await fetch(`${API}/v1/auth/dev-login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: LOGIN_EMAIL }),
  });
  if (!res.ok) throw new Error(`dev login failed with HTTP ${res.status}; is AUTH_DEV_LOGIN_ENABLED on?`);
  const setCookie = res.headers.getSetCookie?.() ?? [];
  const pair = setCookie.map((c) => c.split(';')[0]).find((c) => c.includes('='));
  if (!pair) throw new Error('dev login returned no session cookie');
  session.cookie = pair;
  session.csrf = (await res.json()).csrfToken;
}

async function resolveOrgAndProject() {
  const orgs = await call('GET', '/v1/orgs');
  const org = orgs.find((o) => o.slug === ORG_SLUG);
  if (!org) throw new Error(`organization ${ORG_SLUG} not found; run pnpm db:seed -- --demo`);
  session.orgId = org.id;
  const projects = await call('GET', `/v1/orgs/${org.id}/projects?limit=100`);
  const project = projects.items.find((p) => p.slug === PROJECT_SLUG);
  if (!project) throw new Error(`project ${PROJECT_SLUG} not found; run pnpm db:seed -- --demo`);
  return project;
}

async function resolveTarget(choice) {
  const spec = TARGETS[choice];
  const targets = await call('GET', `/v1/orgs/${session.orgId}/targets`);
  const found = targets.find((t) => t.name === spec.seedName);
  if (!found) throw new Error(`target ${spec.seedName} not found in ${ORG_SLUG}`);
  if (found.kind !== spec.kind)
    throw new Error(`target ${spec.seedName} has kind ${found.kind}, expected ${spec.kind}`);
  return spec.seedName;
}

/** Polls an operation until it reaches a terminal status. Returns the final operation. */
async function waitOperation(operationId, deadline, label) {
  for (;;) {
    const op = await call('GET', `/v1/orgs/${session.orgId}/operations/${operationId}`);
    if (TERMINAL_OPERATION.has(op.status)) return op;
    if (Date.now() > deadline) throw new DemoError('timeout', `${label} operation timed out in ${op.status}`);
    await sleep(POLL_MS);
  }
}

async function getEnvironment(envId) {
  return call('GET', `/v1/orgs/${session.orgId}/environments/${envId}`);
}

function secondsBetween(startIso, endIso) {
  return Number(((Date.parse(endIso) - Date.parse(startIso)) / 1000).toFixed(2));
}

/** Returns the spec revision whose target is `target`, editing the spec only when needed. */
async function ensureSpecTarget(specId, revision, target) {
  const view = await call('GET', `/v1/orgs/${session.orgId}/specs/${specId}/revisions/${revision}`);
  const current = view.contentYaml.match(/^\s*target:\s*(\S+)\s*$/m)?.[1];
  if (current === target) return revision;
  const updated = view.contentYaml.replace(/^(\s*target:\s*)\S.*$/m, `$1${target}`);
  if (updated === view.contentYaml) throw new DemoError('spec_target', 'spec has no target line to set');
  const next = await call(
    'POST',
    `/v1/orgs/${session.orgId}/specs/${specId}/revisions`,
    { baseRevision: revision, contentYaml: updated },
    { expect: [201] },
  );
  const check = next.contentYaml.match(/^\s*target:\s*(\S+)\s*$/m)?.[1];
  if (check !== target) throw new DemoError('spec_target', `spec target is ${check}, expected ${target}`);
  return next.revision;
}

async function runOnce(runNo, choice, project) {
  const tag = `${Date.now().toString(36)}${runNo}`;
  const target = await resolveTarget(choice);
  const deadline = Date.now() + TARGETS[choice].deadlineMs;

  const analysisResp = await call(
    'POST',
    `/v1/orgs/${session.orgId}/projects/${project.id}/analyses`,
    {},
    { expect: [202] },
  );
  const analysisOp = await waitOperation(analysisResp.operation.id, deadline, 'analysis');
  if (analysisOp.status !== 'succeeded')
    throw new DemoError('analysis_failed', `analysis ${analysisOp.status}`);
  const analysis = await call('GET', `/v1/orgs/${session.orgId}/analyses/${analysisResp.analysis.id}`);
  if (analysis.status !== 'succeeded')
    throw new DemoError('analysis_failed', `analysis status ${analysis.status}`);
  if (!analysis.refName) throw new DemoError('analysis_failed', 'analysis has no ref name');
  log(`run ${runNo}: analysis succeeded`);

  const created = await call(
    'POST',
    `/v1/orgs/${session.orgId}/projects/${project.id}/specs`,
    { name: `demo-${tag}`, fromAnalysisId: analysis.id },
    { expect: [201] },
  );
  const revision = await ensureSpecTarget(created.spec.id, created.revision.revision, target);
  log(`run ${runNo}: spec target ${target} at revision ${revision}`);

  const env = await call(
    'POST',
    `/v1/orgs/${session.orgId}/environments`,
    {
      projectId: project.id,
      name: `demo-${tag}`,
      specId: created.spec.id,
      specRevision: revision,
      ref: { type: 'branch', name: analysis.refName },
    },
    { expect: [201] },
  );
  const envId = env.id;
  if (env.target.name !== target)
    throw new DemoError('target_mismatch', `environment target is ${env.target.name}`, envId);

  const plan = await call(
    'POST',
    `/v1/orgs/${session.orgId}/environments/${envId}/plans`,
    { prepare: true },
    { expect: [201] },
  );
  const planId = plan.id;
  let awaiting;
  for (;;) {
    const current = await call('GET', `/v1/orgs/${session.orgId}/plans/${planId}`);
    if (current.status === 'awaiting_approval') {
      awaiting = current;
      break;
    }
    if (BAD_PLAN.has(current.status)) {
      throw new DemoError(
        'plan_failed',
        `plan ${current.status}: ${current.statusReason ?? 'no reason'}`,
        envId,
      );
    }
    if (Date.now() > deadline) throw new DemoError('timeout', `plan stayed in ${current.status}`, envId);
    await sleep(POLL_MS);
  }
  const digest = awaiting.executionPlan?.executionPlanDigest;
  if (!digest) throw new DemoError('plan_failed', 'plan has no execution plan digest', envId);
  if (awaiting.cost?.hourlyUsd == null || awaiting.cost.status === 'unknown') {
    throw new DemoError(
      'cost_unknown',
      `plan cost is ${awaiting.cost?.status ?? 'missing'}; approve in the web UI`,
      envId,
    );
  }
  log(`run ${runNo}: plan awaiting approval`);

  // Starts the clock for time to ready (approval click).
  const approval = await call(
    'POST',
    `/v1/orgs/${session.orgId}/plans/${planId}/approvals`,
    {
      executionPlanDigest: digest,
      acknowledgedCostUsdPerHour: awaiting.cost.hourlyUsd,
      applyImmediately: true,
    },
    { expect: [201] },
  ).catch((err) => {
    if (err.code === 'SELF_APPROVAL_FORBIDDEN') {
      throw new DemoError(
        'self_approval_forbidden',
        'approval refused: alice created the plan and separate approval is on',
        envId,
      );
    }
    throw err;
  });
  const applyOpId = approval.operation?.id;
  if (!applyOpId) throw new DemoError('no_apply', 'approval returned no apply operation', envId);
  const clientStart = Date.now();

  const applyOp = await waitOperation(applyOpId, deadline, 'apply');
  let readyEnv;
  for (;;) {
    readyEnv = await getEnvironment(envId);
    if (readyEnv.status === 'ready') break;
    if (BAD_ENVIRONMENT.has(readyEnv.status)) {
      throw new DemoError(
        `environment_${readyEnv.status}`,
        `environment is ${readyEnv.status}: ${readyEnv.statusLabel}`,
        envId,
      );
    }
    if (Date.now() > deadline)
      throw new DemoError('timeout', `environment stayed in ${readyEnv.status}`, envId);
    await sleep(POLL_MS);
  }
  if (applyOp.status !== 'succeeded') {
    throw new DemoError(
      `apply_${applyOp.status}`,
      `apply ${applyOp.status}: ${applyOp.failure?.code ?? 'no code'}`,
      envId,
    );
  }
  const timeToReadySeconds =
    applyOp.createdAt && applyOp.finishedAt
      ? secondsBetween(applyOp.createdAt, applyOp.finishedAt)
      : Number(((Date.now() - clientStart) / 1000).toFixed(2));
  log(`run ${runNo}: ready in ${timeToReadySeconds}s`);

  const del = await call('DELETE', `/v1/orgs/${session.orgId}/environments/${envId}`, undefined, {
    expect: [202],
  });
  const deleteOp = del.operation ? await waitOperation(del.operation.id, deadline, 'destroy') : null;
  if (deleteOp && deleteOp.status !== 'succeeded') {
    throw new DemoError(
      `destroy_${deleteOp.status}`,
      `destroy ${deleteOp.status}: ${deleteOp.failure?.code ?? 'no code'}`,
      envId,
    );
  }
  const deleteClientStart = Date.now();
  for (;;) {
    const gone = await getEnvironment(envId);
    if (gone.status === 'deleted') break;
    if (BAD_ENVIRONMENT.has(gone.status)) {
      throw new DemoError(`environment_${gone.status}`, `environment is ${gone.status} after delete`, envId);
    }
    if (Date.now() > deadline)
      throw new DemoError('timeout', `environment stayed in ${gone.status} after delete`, envId);
    await sleep(POLL_MS);
  }
  const deleteSeconds =
    deleteOp?.createdAt && deleteOp.finishedAt
      ? secondsBetween(deleteOp.createdAt, deleteOp.finishedAt)
      : Number(((Date.now() - deleteClientStart) / 1000).toFixed(2));
  log(`run ${runNo}: deleted in ${deleteSeconds}s`);
  return { timeToReadySeconds, deleteSeconds };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Number(((sorted[mid - 1] + sorted[mid]) / 2).toFixed(2));
}

async function main() {
  const { target, repeat } = parseArgs(process.argv.slice(2));
  await login();
  const project = await resolveOrgAndProject();
  const results = [];
  for (let run = 1; run <= repeat; run += 1) {
    try {
      const timing = await runOnce(run, target, project);
      const line = { run, target, ...timing, outcome: 'ready_and_deleted' };
      results.push(line);
      process.stdout.write(`${JSON.stringify(line)}\n`);
    } catch (err) {
      const outcome = err instanceof DemoError ? err.outcome : (err.code ?? 'unexpected_error').toLowerCase();
      process.stdout.write(
        `${JSON.stringify({ run, target, timeToReadySeconds: null, deleteSeconds: null, outcome })}\n`,
      );
      log(`run ${run} stopped: ${err.message}`);
      if (err instanceof DemoError && err.envId) {
        log(
          `environment ${err.envId} was left in place. Delete it in the web UI (project notes, ${WEB_ORIGIN}).`,
        );
      }
      process.exitCode = 1;
      return;
    }
  }
  const times = results.map((r) => r.timeToReadySeconds);
  const deletes = results.map((r) => r.deleteSeconds);
  const summary = {
    summary: true,
    target,
    runs: results.length,
    timeToReadySeconds: { min: Math.min(...times), median: median(times), max: Math.max(...times) },
    deleteSeconds: { min: Math.min(...deletes), median: median(deletes), max: Math.max(...deletes) },
  };
  process.stdout.write(`${JSON.stringify(summary)}\n`);
}

main().catch((err) => {
  log(`demo failed before a run started: ${err.message}`);
  process.exitCode = 1;
});
