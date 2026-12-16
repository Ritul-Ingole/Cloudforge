#!/usr/bin/env node
// Gate G-M2 (CF-024): black-box walkthrough of sign-in, organizations, tenant isolation, CSRF/Origin,
// API keys, invitations, idempotency, secrets and rate limiting against a RUNNING local API.
//
//   pnpm dev:api            # in another terminal (after `pnpm db:reset -- --yes`)
//   node scripts/gates/m2-smoke.mjs
//
// Settings (environment): API_PUBLIC_URL (default http://localhost:4000), WEB_ORIGIN (default
// http://localhost:3000). Dependency-free: Node built-ins and fetch only. Synthetic seed users only.
// Output never contains cookies, CSRF tokens, API key secrets, invitation tokens or secret values.
// The last step trips the dev-login rate limit, so wait 60 seconds before running the script again.
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const API = (process.env.API_PUBLIC_URL ?? 'http://localhost:4000').replace(/\/+$/, '');
const WEB_ORIGIN = process.env.WEB_ORIGIN ?? 'http://localhost:3000';
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SECRET_NAME = /^[a-z][a-z0-9-]{1,62}$/;
const RUN = randomBytes(4).toString('hex');

class GateFailure extends Error {}

function check(condition, message) {
  if (!condition) throw new GateFailure(message);
}

let stepNumber = 0;
function pass(text) {
  stepNumber += 1;
  console.log(`PASS step ${String(stepNumber)}: ${text}`);
}

/** One signed-in browser: its cookie jar and CSRF token live in memory only. */
function newClient() {
  return { cookies: new Map(), csrf: null };
}

function storeCookies(client, res) {
  for (const line of res.headers.getSetCookie()) {
    const [pair] = line.split(';');
    const index = pair.indexOf('=');
    const name = pair.slice(0, index).trim();
    const value = pair.slice(index + 1).trim();
    if (value === '' || /max-age=0/i.test(line)) client.cookies.delete(name);
    else client.cookies.set(name, value);
  }
}

/**
 * Sends one request. `opts.csrf` and `opts.origin` default to the correct values for a signed-in
 * browser; pass `false` to leave a header out, or a string to override it.
 */
async function call(client, method, path, opts = {}) {
  const headers = { Accept: 'application/json' };
  if (client !== null && client.cookies.size > 0) {
    headers.Cookie = [...client.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  if (opts.bearer !== undefined) headers.Authorization = `Bearer ${opts.bearer}`;
  const unsafe = method !== 'GET' && method !== 'HEAD';
  if (client !== null && unsafe) {
    if (opts.origin !== false) headers.Origin = typeof opts.origin === 'string' ? opts.origin : WEB_ORIGIN;
    if (opts.csrf !== false && client.csrf !== null) headers['X-CSRF-Token'] = client.csrf;
  }
  if (client === null && unsafe && opts.origin !== false) headers.Origin = WEB_ORIGIN;
  if (opts.idempotencyKey !== undefined) headers['Idempotency-Key'] = opts.idempotencyKey;
  let body;
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  const res = await fetch(`${API}${path}`, { method, headers, body, redirect: 'manual' });
  const text = await res.text();
  let json = null;
  if (text !== '') {
    try {
      json = JSON.parse(text);
    } catch {
      // Not JSON: leave json null.
    }
  }
  if (client !== null) storeCookies(client, res);
  return { status: res.status, headers: res.headers, text, json };
}

/** JSON text with object keys sorted, so two bodies compare equal when they hold the same data. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function expectStatus(res, status, what) {
  const code = res.json?.error?.code;
  check(
    res.status === status,
    `${what}: expected ${String(status)}, got ${String(res.status)}${code ? ` (${code})` : ''}`,
  );
}

function expectError(res, status, code, what) {
  expectStatus(res, status, what);
  const error = res.json?.error;
  check(
    typeof error === 'object' &&
      error !== null &&
      typeof error.message === 'string' &&
      typeof error.requestId === 'string',
    `${what}: response is not the standard error envelope`,
  );
  check(error.code === code, `${what}: expected error code ${code}, got ${String(error.code)}`);
}

async function devLogin(email) {
  const client = newClient();
  const res = await call(client, 'POST', '/v1/auth/dev-login', { body: { email } });
  if (res.status === 429) {
    throw new GateFailure(
      `dev login for ${email} was rate limited (429). A previous run tripped the limit: wait 60 seconds and run again.`,
    );
  }
  expectStatus(res, 200, `dev login ${email}`);
  check(
    typeof res.json?.csrfToken === 'string' && client.cookies.has('cf_session'),
    `dev login ${email}: no session`,
  );
  client.csrf = res.json.csrfToken;
  return { client, session: res.json };
}

/** Runs psql inside the compose Postgres container (argv array, no shell). */
function psql(query) {
  return new Promise((resolve, reject) => {
    const args = [
      'compose',
      '-f',
      'infra/local/compose.yaml',
      'exec',
      '-T',
      'postgres',
      'psql',
      '-U',
      'cloudforge',
      '-d',
      'cloudforge',
      '-At',
      '-c',
      query,
    ];
    const child = spawn('docker', args, { cwd: ROOT, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => reject(new GateFailure(`could not start docker: ${e.message}`)));
    child.on('close', (code) => {
      if (code !== 0)
        reject(new GateFailure(`psql failed (exit ${String(code)}): ${err.trim().slice(0, 200)}`));
      else resolve(out.trim());
    });
  });
}

async function main() {
  console.log(`G-M2 gate against ${API} (run ${RUN})`);

  // 1. Dev login as alice; the session lists acme with role owner.
  const alice = await devLogin('alice@acme.test');
  const acme = alice.session.memberships.find((m) => m.organization.slug === 'acme');
  check(
    acme !== undefined && acme.role === 'owner',
    'alice is not owner of acme in GET /v1/session memberships',
  );
  const sessionRes = await call(alice.client, 'GET', '/v1/session');
  expectStatus(sessionRes, 200, 'GET /v1/session');
  check(
    sessionRes.json.memberships.some((m) => m.organization.slug === 'acme' && m.role === 'owner'),
    'GET /v1/session: memberships do not contain acme as owner',
  );
  check(UUID.test(acme.organization.id), 'acme organization id is not a UUID');
  pass('alice signed in; GET /v1/session memberships contain acme (owner)');

  // 2. Create an organization; the list shows it.
  const slug = `gate-${RUN}`;
  const created = await call(alice.client, 'POST', '/v1/orgs', { body: { name: `Gate ${RUN}`, slug } });
  expectStatus(created, 201, 'POST /v1/orgs');
  const gateOrgId = created.json.id;
  check(UUID.test(gateOrgId), 'created organization has no UUID id');
  const listed = await call(alice.client, 'GET', '/v1/orgs');
  expectStatus(listed, 200, 'GET /v1/orgs');
  check(
    listed.json.some((o) => o.id === gateOrgId && o.slug === slug),
    'GET /v1/orgs does not list the new organization',
  );
  pass(`created org ${slug}; GET /v1/orgs lists it`);

  // 3. A user of another organization cannot see acme.
  const eve = await devLogin('eve@globex.test');
  const foreign = await call(eve.client, 'GET', `/v1/orgs/${acme.organization.id}`);
  expectError(foreign, 404, 'NOT_FOUND', 'eve reading acme');
  pass('eve (globex owner) requesting acme gets 404 NOT_FOUND');

  // 4. CSRF and Origin. Each request is valid except for the one thing under test.
  const noToken = await call(alice.client, 'PATCH', `/v1/orgs/${gateOrgId}`, {
    body: { name: `Gate ${RUN} renamed` },
    csrf: false,
  });
  expectError(noToken, 403, 'CSRF_INVALID', 'unsafe request without CSRF token');
  const badOrigin = await call(alice.client, 'PATCH', `/v1/orgs/${gateOrgId}`, {
    body: { name: `Gate ${RUN} renamed` },
    origin: 'http://evil.test',
  });
  expectError(badOrigin, 403, 'ORIGIN_FORBIDDEN', 'unsafe request with a wrong Origin');
  const unchanged = await call(alice.client, 'GET', `/v1/orgs/${gateOrgId}`);
  check(unchanged.json?.name === `Gate ${RUN}`, 'a rejected request changed the organization name');
  pass(
    `missing CSRF token (correct Origin) -> 403 ${noToken.json.error.code}; wrong Origin (valid token) -> 403 ${badOrigin.json.error.code}`,
  );

  // 5. API key: read works, PATCH is out of scope, revoked key is rejected.
  const keyRes = await call(alice.client, 'POST', `/v1/orgs/${acme.organization.id}/api-keys`, {
    body: { name: `gate-${RUN}`, scopes: ['read'] },
  });
  expectStatus(keyRes, 201, 'create API key');
  const bearer = keyRes.json.secret;
  const keyId = keyRes.json.apiKey.id;
  const prefix = keyRes.json.apiKey.keyPrefix;
  check(
    typeof bearer === 'string' && bearer.startsWith(prefix),
    'API key secret does not start with its prefix',
  );
  const keyRead = await call(null, 'GET', `/v1/orgs/${acme.organization.id}`, { bearer });
  expectStatus(keyRead, 200, 'GET acme with read key');
  const keyPatch = await call(null, 'PATCH', `/v1/orgs/${acme.organization.id}`, {
    bearer,
    body: { name: 'Acme' },
  });
  expectError(keyPatch, 403, 'SCOPE_INSUFFICIENT', 'PATCH acme with read key');
  const revoke = await call(alice.client, 'DELETE', `/v1/orgs/${acme.organization.id}/api-keys/${keyId}`);
  expectStatus(revoke, 204, 'revoke API key');
  const afterRevoke = await call(null, 'GET', `/v1/orgs/${acme.organization.id}`, { bearer });
  expectError(afterRevoke, 401, 'API_KEY_REVOKED', 'GET acme with revoked key');
  pass(`key ${prefix}: GET 200, PATCH 403 SCOPE_INSUFFICIENT, after revoke 401 API_KEY_REVOKED`);

  // 6. Invitation: dave (not a member of the gate org) accepts it.
  const invite = await call(alice.client, 'POST', `/v1/orgs/${gateOrgId}/invitations`, {
    body: { role: 'developer' },
  });
  expectStatus(invite, 201, 'create invitation');
  const dave = await devLogin('dave@acme.test');
  check(
    !dave.session.memberships.some((m) => m.organization.id === gateOrgId),
    'dave is already a member of the gate organization',
  );
  const accepted = await call(dave.client, 'POST', '/v1/invitations/accept', {
    body: { token: invite.json.token },
  });
  expectStatus(accepted, 200, 'accept invitation');
  const members = await call(alice.client, 'GET', `/v1/orgs/${gateOrgId}/members`);
  expectStatus(members, 200, 'list members');
  check(
    members.json.some((m) => m.user.email === 'dave@acme.test' && m.role === 'developer'),
    'dave is not a developer member after accepting',
  );
  const daveSession = await call(dave.client, 'GET', '/v1/session');
  check(
    daveSession.json.memberships.some((m) => m.organization.id === gateOrgId),
    "dave's session does not list the gate organization",
  );
  pass('invitation created by alice and accepted by dave; membership exists (developer)');

  // 7. Idempotent POST /v1/orgs: the second call replays the first.
  const key = randomUUID();
  const body = { name: `Idem ${RUN}`, slug: `idem-${RUN}` };
  const first = await call(alice.client, 'POST', '/v1/orgs', { body, idempotencyKey: key });
  expectStatus(first, 201, 'first idempotent POST /v1/orgs');
  const second = await call(alice.client, 'POST', '/v1/orgs', { body, idempotencyKey: key });
  expectStatus(second, 201, 'second idempotent POST /v1/orgs');
  check(
    second.headers.get('idempotent-replayed') === 'true',
    'second response has no Idempotent-Replayed: true',
  );
  check(first.headers.get('idempotent-replayed') === null, 'first response carries Idempotent-Replayed');
  // JSON objects are unordered: the replay comes from a JSONB copy, so key order may differ.
  check(canonical(first.json) === canonical(second.json), 'replayed body differs from the first body');
  pass('same Idempotency-Key twice: identical body, Idempotent-Replayed: true on the second');

  // 8. Secret: write-only, and stored as ciphertext.
  const secretName = 'gate-secret';
  check(
    SECRET_NAME.test(secretName) && UUID.test(gateOrgId),
    'refusing to build the query from unvalidated values',
  );
  const plain = `gate-value-${randomBytes(12).toString('hex')}`;
  const put = await call(alice.client, 'PUT', `/v1/orgs/${gateOrgId}/secrets/${secretName}`, {
    body: { value: plain },
  });
  expectStatus(put, 200, 'PUT secret');
  check(put.json.name === secretName && !put.text.includes(plain), 'PUT secret response contains the value');
  const secrets = await call(alice.client, 'GET', `/v1/orgs/${gateOrgId}/secrets`);
  expectStatus(secrets, 200, 'GET secrets');
  check(
    secrets.json.some((s) => s.name === secretName),
    'GET secrets does not list the secret',
  );
  check(!secrets.text.includes(plain), 'GET secrets response contains the value');
  check(
    secrets.json.every((s) => Object.keys(s).sort().join(',') === 'createdAt,name,updatedAt'),
    'GET secrets items have fields other than name, createdAt, updatedAt',
  );
  const hex = await psql(
    `SELECT encode(ciphertext, 'hex') FROM secrets WHERE organization_id = '${gateOrgId}' AND scope_key = 'org' AND name = '${secretName}'`,
  );
  check(/^[0-9a-f]+$/.test(hex), 'ciphertext not found in the database');
  const stored = Buffer.from(hex, 'hex');
  check(!stored.includes(Buffer.from(plain)), 'stored ciphertext contains the plaintext');
  check(
    stored.length >= 1 + 12 + 16 + Buffer.byteLength(plain),
    'stored value is shorter than version+iv+tag+ciphertext',
  );
  pass(
    `secret ${secretName}: no value in PUT/GET responses; stored as ${String(stored.length)} bytes of ciphertext without the plaintext`,
  );

  // 9. Rate limit, last: dev login allows 10 attempts a minute per IP.
  let limited = null;
  let attempts = 0;
  for (; attempts < 11 && limited === null; attempts += 1) {
    const res = await call(newClient(), 'POST', '/v1/auth/dev-login', { body: { email: 'alice@acme.test' } });
    if (res.status === 429) limited = res;
    else expectStatus(res, 200, 'dev login before the limit');
  }
  check(limited !== null, 'no 429 after 11 further dev-login attempts');
  expectError(limited, 429, 'RATE_LIMITED', 'dev login over the limit');
  const retryAfter = limited.headers.get('retry-after');
  check(retryAfter !== null && Number(retryAfter) > 0, 'the 429 response has no usable Retry-After header');
  pass(
    `dev login limited after ${String(attempts)} more attempts: 429 RATE_LIMITED, Retry-After ${retryAfter}s`,
  );

  console.log(`G-M2 gate: all ${String(stepNumber)} steps passed`);
}

main().catch((error) => {
  const message =
    error instanceof GateFailure ? error.message : `unexpected error: ${String(error?.message ?? error)}`;
  console.error(`FAIL step ${String(stepNumber + 1)}: ${message}`);
  process.exit(1);
});
