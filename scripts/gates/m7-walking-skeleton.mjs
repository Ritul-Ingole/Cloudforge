#!/usr/bin/env node
// Gate G-M7 (CF-056): the walking skeleton on the simulated target, black box over HTTP and SSE against a RUNNING
// local API and a separately running worker:
//   analysis -> spec from analysis -> environment -> plan (prepare) -> approve -> apply -> ready -> extend ->
//   delete -> deleted, with every lifecycle event observed on one organization event stream.
//
//   pnpm db:reset -- --yes && pnpm db:seed -- --demo
//   pnpm dev:api      # terminal 1
//   pnpm dev:worker   # terminal 2
//   node scripts/gates/m7-walking-skeleton.mjs
//
// Settings (environment): API_PUBLIC_URL (default http://localhost:4000), WEB_ORIGIN (default
// http://localhost:3000). Dependency-free: Node built-ins and fetch only. Signs in once as the seed user
// alice@acme.test and does not retry: on a 429 wait 60 seconds and run again. Output never contains cookies, CSRF
// tokens or secret values. Exit code 0 only when every step passed.
import { randomBytes, randomUUID } from 'node:crypto';

const API = (process.env.API_PUBLIC_URL ?? 'http://localhost:4000').replace(/\/+$/, '');
const WEB_ORIGIN = process.env.WEB_ORIGIN ?? 'http://localhost:3000';
const STEP_TIMEOUT_MS = 60_000;
const POLL_MS = 100;
const RUN = randomBytes(3).toString('hex');
const STARTED = Date.now();

class GateFailure extends Error {}

function check(condition, message) {
  if (!condition) throw new GateFailure(message);
}

let stepNumber = 0;
function pass(text) {
  stepNumber += 1;
  console.log(`PASS step ${String(stepNumber)}: ${text}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const bySeq = (a, b) => a - b;

/** One signed-in browser: its cookie jar and CSRF token live in memory only. */
const client = { cookies: new Map(), csrf: null };

function storeCookies(res) {
  for (const line of res.headers.getSetCookie()) {
    const [pair] = line.split(';');
    const index = pair.indexOf('=');
    const name = pair.slice(0, index).trim();
    const value = pair.slice(index + 1).trim();
    if (value === '' || /max-age=0/i.test(line)) client.cookies.delete(name);
    else client.cookies.set(name, value);
  }
}

const cookieHeader = () => [...client.cookies].map(([k, v]) => `${k}=${v}`).join('; ');

/** Sends one request as the signed-in user. Unsafe methods carry Origin and the CSRF token; `idempotent` adds a fresh key. */
async function call(method, path, { body, idempotent = false } = {}) {
  const headers = { Accept: 'application/json' };
  if (client.cookies.size > 0) headers.Cookie = cookieHeader();
  if (method !== 'GET' && method !== 'HEAD') {
    headers.Origin = WEB_ORIGIN;
    if (client.csrf !== null) headers['X-CSRF-Token'] = client.csrf;
  }
  if (idempotent) headers['Idempotency-Key'] = randomUUID();
  let payload;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${API}${path}`, { method, headers, body: payload, redirect: 'manual' });
  const text = await res.text();
  let json = null;
  if (text !== '') {
    try {
      json = JSON.parse(text);
    } catch {
      // Not JSON: leave json null.
    }
  }
  storeCookies(res);
  return { status: res.status, json };
}

function expectStatus(res, status, what) {
  const code = res.json?.error?.code;
  check(
    res.status === status,
    `${what}: expected ${String(status)}, got ${String(res.status)}${code ? ` (${code})` : ''}`,
  );
}

/** The newest operation id seen, for the failure report. */
let lastOperationId = null;
const rememberOperation = (operation) => {
  if (operation && typeof operation.id === 'string') lastOperationId = operation.id;
};

/** Prints the last operation and its logs. Best effort: it must never hide the original failure. */
async function reportLastOperation(orgPath) {
  if (lastOperationId === null) {
    console.log('last operation: none yet');
    return;
  }
  try {
    const op = await call('GET', `${orgPath}/operations/${lastOperationId}`);
    const o = op.json ?? {};
    console.log(
      `last operation: ${lastOperationId} type=${String(o.type)} status=${String(o.status)} phase=${String(o.phase)} ` +
        `attempts=${String(o.attemptCount)}/${String(o.maxAttempts)} failure=${JSON.stringify(o.failure ?? null)}`,
    );
    const logs = await call('GET', `${orgPath}/operations/${lastOperationId}/logs?limit=50`);
    for (const line of logs.json?.items ?? []) {
      console.log(`  log #${String(line.seq)} [${line.level}] ${line.phase ?? '-'} ${line.message}`);
    }
  } catch (err) {
    console.log(
      `last operation: could not be read (${err instanceof Error ? err.message : 'unknown error'})`,
    );
  }
}

/**
 * ONE organization event stream, opened before the first action. Every event is buffered. If the stream drops it
 * reconnects once with Last-Event-ID; a second drop marks it broken and the waiting step fails.
 */
async function openEventStream(orgPath) {
  const events = []; // { seq, type, envelope } in arrival order, first arrival of each sequence only
  const seen = new Set();
  const state = { broken: null, resyncs: 0, reconnects: 0, stopped: false, lastId: null, controller: null };

  async function connect(attempt) {
    state.controller = new AbortController();
    const headers = { Accept: 'text/event-stream', Cookie: cookieHeader() };
    if (state.lastId !== null) headers['Last-Event-ID'] = state.lastId;
    const res = await fetch(`${API}${orgPath}/stream`, { headers, signal: state.controller.signal });
    check(res.status === 200, `event stream: expected 200, got ${String(res.status)}`);
    check(
      (res.headers.get('content-type') ?? '').startsWith('text/event-stream'),
      'event stream: content-type is not text/event-stream',
    );
    void pump(res, attempt);
  }

  async function pump(res, attempt) {
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for await (const chunk of res.body) {
        buffer += decoder.decode(chunk, { stream: true });
        for (;;) {
          const cut = buffer.indexOf('\n\n');
          if (cut < 0) break;
          const raw = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 2);
          take(raw);
        }
      }
    } catch {
      // The connection dropped: handled below.
    }
    if (state.stopped) return;
    if (attempt === 0) {
      state.reconnects += 1;
      try {
        await connect(1);
        return;
      } catch (err) {
        state.broken = `event stream could not reconnect (${err instanceof Error ? err.message : 'error'})`;
        return;
      }
    }
    state.broken = 'event stream dropped twice';
  }

  function take(raw) {
    let id = null;
    let type = null;
    let data = null;
    for (const line of raw.split('\n')) {
      if (line.startsWith('id: ')) id = line.slice(4);
      else if (line.startsWith('event: ')) type = line.slice(7);
      else if (line.startsWith('data: ')) data = line.slice(6);
    }
    if (type === 'resync') {
      state.resyncs += 1;
      return;
    }
    if (id === null || type === null || data === null) return; // retry and ping lines
    const seq = Number(id);
    state.lastId = id;
    if (seen.has(seq)) return; // a replay after a reconnect may repeat an event
    seen.add(seq);
    events.push({ seq, type, envelope: JSON.parse(data) });
  }

  await connect(0);
  return {
    events,
    state,
    stop() {
      state.stopped = true;
      state.controller?.abort();
    },
    /** Waits until an event matching `predicate` is in the buffer (60 s). Returns the event. */
    async waitFor(label, predicate) {
      const deadline = Date.now() + STEP_TIMEOUT_MS;
      for (;;) {
        const found = events.find(predicate);
        if (found !== undefined) return found;
        check(state.broken === null, `waiting for ${label}: ${String(state.broken)}`);
        check(
          state.resyncs === 0,
          `waiting for ${label}: the stream asked for a resync, the gate cannot continue`,
        );
        check(Date.now() < deadline, `timed out after 60 s waiting for ${label}`);
        await sleep(25);
      }
    },
  };
}

/** Polls `read` until `done(value)` is true (60 s). */
async function pollUntil(label, read, done) {
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    check(Date.now() < deadline, `timed out after 60 s waiting for ${label}`);
    await sleep(POLL_MS);
  }
}

async function allEnvironmentEvents(orgPath, environmentId) {
  const items = [];
  let after = 0;
  for (let page = 0; page < 100; page += 1) {
    const res = await call(
      'GET',
      `${orgPath}/environments/${environmentId}/events?afterSeq=${String(after)}&limit=200`,
    );
    expectStatus(res, 200, 'list environment events');
    items.push(...res.json.items);
    if (res.json.nextAfterSeq === null) return items;
    after = res.json.nextAfterSeq;
  }
  throw new GateFailure('the environment events endpoint did not end after 100 pages');
}

async function run() {
  // 1. Sign in once (no retries).
  const login = await call('POST', '/v1/auth/dev-login', { body: { email: 'alice@acme.test' } });
  if (login.status === 429) {
    throw new GateFailure('dev login was rate limited (429): wait 60 s and run the gate again');
  }
  expectStatus(login, 200, 'dev login alice@acme.test');
  check(
    typeof login.json?.csrfToken === 'string' && client.cookies.has('cf_session'),
    'dev login: no session',
  );
  client.csrf = login.json.csrfToken;
  const membership = (login.json.memberships ?? []).find((m) => m.organization.slug === 'acme');
  check(membership !== undefined, 'alice is not a member of the organization "acme" (run db:seed -- --demo)');
  const orgPath = `/v1/orgs/${membership.organization.id}`;
  pass('signed in as alice@acme.test (once, no retries)');

  try {
    // The event stream is opened before the first action.
    const stream = await openEventStream(orgPath);
    pass('opened one organization event stream (text/event-stream) before the first action');

    // 2. Project, analysis.
    const projects = await call('GET', `${orgPath}/projects`);
    expectStatus(projects, 200, 'list projects');
    const project = (projects.json.items ?? []).find((p) => p.slug === 'notes');
    check(project !== undefined, 'project "notes" not found (run db:seed -- --demo)');
    pass('found project "notes"');

    const created = await call('POST', `${orgPath}/projects/${project.id}/analyses`, {
      body: {},
      idempotent: true,
    });
    expectStatus(created, 202, 'create analysis');
    rememberOperation(created.json.operation);
    const analysisId = created.json.analysis.id;
    const analysis = await pollUntil(
      'the analysis to succeed',
      async () => (await call('GET', `${orgPath}/analyses/${analysisId}`)).json,
      (a) => a?.status === 'succeeded' || a?.status === 'failed' || a?.status === 'unsupported',
    );
    check(analysis.status === 'succeeded', `analysis ended ${String(analysis.status)}, expected succeeded`);
    pass('analysis succeeded');

    // 3. Spec from the analysis. The draft takes the first enabled target by name ("local"), so the target is
    //    replaced with "sim" in a second revision (createSpec cannot choose a target).
    const spec = await call('POST', `${orgPath}/projects/${project.id}/specs`, {
      body: { name: `gate-spec-${RUN}`, fromAnalysisId: analysisId },
      idempotent: true,
    });
    expectStatus(spec, 201, 'create spec from analysis');
    const draft = spec.json.revision;
    check(draft.revision === 1 && typeof draft.contentYaml === 'string', 'draft revision 1 not returned');
    const targetLine = /^( {2}target:).*$/m;
    check(targetLine.test(draft.contentYaml), 'draft spec has no "  target:" line under "spec:"');
    const simYaml = draft.contentYaml.replace(targetLine, '$1 sim');
    check(/^ {2}target: sim$/m.test(simYaml), 'could not set the spec target to sim');
    const revision = await call('POST', `${orgPath}/specs/${spec.json.spec.id}/revisions`, {
      body: { baseRevision: 1, contentYaml: simYaml },
      idempotent: true,
    });
    expectStatus(revision, 201, 'create spec revision with target sim');
    check(revision.json.revision === 2, `expected revision 2, got ${String(revision.json.revision)}`);
    pass('created a spec from the analysis and set its target to sim (revision 2)');

    // 4. Environment.
    const envName = `gate-${RUN}`;
    const env = await call('POST', `${orgPath}/environments`, {
      body: {
        projectId: project.id,
        name: envName,
        specId: spec.json.spec.id,
        specRevision: 2,
        ref: { type: 'branch', name: 'main' },
      },
      idempotent: true,
    });
    expectStatus(env, 201, 'create environment');
    const envId = env.json.id;
    check(
      env.json.target?.kind === 'simulated',
      `environment target kind is "${String(env.json.target?.kind)}", expected "simulated": aborting`,
    );
    pass(`created environment ${envName} on target ${env.json.target.name} (simulated)`);

    // 5. Plan, prepare, wait for awaiting_approval on the stream.
    const plan = await call('POST', `${orgPath}/environments/${envId}/plans`, {
      body: { prepare: true },
      idempotent: true,
    });
    expectStatus(plan, 201, 'create plan');
    const planId = plan.json.id;
    await stream.waitFor(
      'plan.awaiting_approval',
      (e) => e.type === 'plan.awaiting_approval' && e.envelope.data.planId === planId,
    );
    pass('SSE delivered plan.awaiting_approval');
    const ready = await call('GET', `${orgPath}/plans/${planId}`);
    expectStatus(ready, 200, 'get plan');
    const digest = ready.json.executionPlan?.executionPlanDigest;
    check(typeof digest === 'string', 'the plan has no execution plan digest');

    // 6. Approve and apply.
    const approval = await call('POST', `${orgPath}/plans/${planId}/approvals`, {
      body: { executionPlanDigest: digest, acknowledgedCostUsdPerHour: '0', applyImmediately: true },
      idempotent: true,
    });
    expectStatus(approval, 201, 'approve plan');
    rememberOperation(approval.json.operation);
    await stream.waitFor(
      'environment.ready',
      (e) => e.type === 'environment.ready' && e.envelope.environmentId === envId,
    );
    pass('SSE delivered environment.ready');
    const live = await call('GET', `${orgPath}/environments/${envId}`);
    expectStatus(live, 200, 'get environment');
    check(live.json.status === 'ready', `environment status is ${String(live.json.status)}, expected ready`);
    check(
      Array.isArray(live.json.endpoints) && live.json.endpoints.length > 0,
      'the environment has no endpoints',
    );
    for (const endpoint of live.json.endpoints) {
      const host = new URL(endpoint.url).hostname;
      check(host.endsWith('.invalid'), `endpoint host "${host}" does not end in .invalid`);
    }
    pass(`endpoints present, all hosts end in .invalid (${String(live.json.endpoints.length)})`);

    // 7. Extend.
    const before = Date.parse(live.json.expiresAt);
    const extended = await call('POST', `${orgPath}/environments/${envId}/extend`, { body: { hours: 1 } });
    expectStatus(extended, 200, 'extend environment');
    const after = Date.parse(extended.json.expiresAt);
    check(after > before, 'expiresAt did not move');
    check(after - before === 3_600_000, `expiresAt moved by ${String(after - before)} ms, expected 3600000`);
    pass('extended by 1 h, expiresAt moved by exactly 1 h');

    // 8. Delete.
    const deleted = await call('DELETE', `${orgPath}/environments/${envId}`, { idempotent: true });
    expectStatus(deleted, 202, 'delete environment');
    rememberOperation(deleted.json.operation);
    await stream.waitFor(
      'environment.deleted',
      (e) => e.type === 'environment.deleted' && e.envelope.environmentId === envId,
    );
    pass('SSE delivered environment.deleted');
    const gone = await call('GET', `${orgPath}/environments/${envId}`);
    check(
      gone.json?.status === 'deleted',
      `environment status is ${String(gone.json?.status)}, expected deleted`,
    );
    if (deleted.json.operation !== null) {
      await pollUntil(
        'the destroy operation to finish',
        async () => (await call('GET', `${orgPath}/operations/${deleted.json.operation.id}`)).json,
        (o) => o?.status === 'succeeded' || o?.status === 'failed',
      );
    }

    // 9. AC-3: the stream carried every event of the environment, in order.
    const stored = await allEnvironmentEvents(orgPath, envId);
    const storedSeqs = stored.map((e) => e.sequence).sort(bySeq);
    const lastStored = storedSeqs.at(-1);
    await stream.waitFor(
      `the last stored event (sequence ${String(lastStored)})`,
      (e) => e.seq === lastStored,
    );
    const mine = stream.events.filter((e) => e.envelope.environmentId === envId);
    const sseSeqs = mine.map((e) => e.seq);
    for (let i = 1; i < sseSeqs.length; i += 1) {
      check(
        sseSeqs[i] > sseSeqs[i - 1],
        `SSE order is broken: ${String(sseSeqs[i - 1])} then ${String(sseSeqs[i])}`,
      );
    }
    const missing = storedSeqs.filter((s) => !sseSeqs.includes(s));
    const extra = sseSeqs.filter((s) => !storedSeqs.includes(s));
    check(
      missing.length === 0 && extra.length === 0,
      `SSE and the events endpoint differ: missing from SSE [${missing.join(', ')}], not stored [${extra.join(', ')}]`,
    );
    check(stream.state.resyncs === 0, 'the stream asked for a resync');
    console.log(
      `SSE events for the environment: ${String(sseSeqs.length)}; stored events: ${String(storedSeqs.length)}`,
    );
    pass('SSE and GET /environments/{id}/events carry the same sequences, SSE in ascending order, no gaps');
    stream.stop();

    console.log(`event sequence numbers (environment ${envName}): ${sseSeqs.join(' ')}`);
    console.log(`event types in order: ${mine.map((e) => e.type).join(' ')}`);
    console.log(`stream reconnects: ${String(stream.state.reconnects)}`);
    console.log(`total duration: ${((Date.now() - STARTED) / 1000).toFixed(1)} s`);
    console.log('GATE G-M7: PASS');
  } catch (err) {
    await reportLastOperation(orgPath);
    throw err;
  }
}

run().then(
  () => {
    process.exit(0);
  },
  (err) => {
    console.log(`FAIL: ${err instanceof Error ? err.message : String(err)}`);
    console.log('GATE G-M7: FAIL');
    process.exit(1);
  },
);
