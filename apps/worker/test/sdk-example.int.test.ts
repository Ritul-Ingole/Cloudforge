import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { newId } from '@cloudforge/core';
import { waitFor } from '@cloudforge/test-utils';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createConsumer } from '../src/consumer/loop.js';
import { createDispatcher } from '../src/dispatcher/leader.js';
import { signWebhook } from '../src/dispatcher/sign.js';
import { createRegistry } from '../src/handlers/registry.js';
import { createRelay } from '../src/relay/relay.js';
import { setupLifecycle } from './api-harness.js';
import { TEST_SECRET_BOX, createHarness } from './helpers.js';

/**
 * T-EVT-04: examples/nexus-client/run.mjs drives a whole simulated lifecycle through a real API on a real port, using
 * only the SDK and an API key. The worker (relay and consumer) runs in this process. This test never imports the SDK:
 * the example is a child process (tsx with the `development` condition, so the SDK source is used and no build is
 * needed).
 */

const ROOT = path.resolve(import.meta.dirname, '../../..');
const TSX = path.join(ROOT, 'node_modules/tsx/dist/cli.mjs');
const EXAMPLE_DIR = path.join(ROOT, 'examples/nexus-client');
const RUN_TIMEOUT_MS = 120_000;

const lc = await setupLifecycle('sdk-ex');
const { r, t, db } = lc;
const h = await createHarness({}, { td: r.h.td, db: r.h.deps.db });

// The simulator answers at once, so the example finishes in seconds.
await db.deploymentTarget.update({
  where: { id: lc.sim.id },
  data: {
    config: {
      kind: 'simulated',
      delays: { buildMs: 0, planMs: 0, applyMsPerResource: 0, healthMs: 0 },
      faults: [],
    },
  },
});

// A real API on a random port.
const server = http.createServer(r.h.app);
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const baseUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;

// The key exists only in this test database. It is created through the real API, so it is hashed like any other.
const keyRes = await t.owner.agent.call('post', r.orgPath('/api-keys'), {
  name: 'sdk-example',
  scopes: ['read', 'environments:write', 'plans:approve-local'],
});
expect(keyRes.status).toBe(201);
const apiKey = (keyRes.body as { secret: string }).secret;
const { specId } = await lc.createSpec();

const relay = createRelay({
  db: h.db,
  queue: h.resetQueue(),
  clock: h.clock,
  logger: h.deps.logger,
  intervalMs: 20,
});
const consumer = createConsumer(h.deps, createRegistry('production'));
relay.start();
consumer.start();

type Child = {
  proc: ChildProcess;
  out: () => string;
  err: () => string;
  exited: Promise<number | null>;
  kill: () => void;
};
const children: Child[] = [];

/** Starts `script` under tsx in its own process group, so killing the group also ends tsx's child node. */
function spawnScript(script: string, env: Record<string, string>): Child {
  const proc = spawn(process.execPath, [TSX, '--conditions=development', path.join(EXAMPLE_DIR, script)], {
    cwd: ROOT,
    env: { ...env },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  proc.stdout.on('data', (c: Buffer) => {
    out += c.toString('utf8');
  });
  proc.stderr.on('data', (c: Buffer) => {
    err += c.toString('utf8');
  });
  const exited = new Promise<number | null>((resolve) => {
    proc.on('exit', (code) => {
      resolve(code);
    });
  });
  const kill = (): void => {
    if (proc.pid === undefined) return;
    try {
      process.kill(-proc.pid, 'SIGKILL');
    } catch {
      // already gone
    }
  };
  const child = { proc, out: () => out, err: () => err, exited, kill };
  children.push(child);
  return child;
}

/** Runs the example to the end (hard limit 120 s) and always kills what is left. */
async function runExample(): Promise<{ code: number | null; out: string; err: string }> {
  const child = spawnScript('run.mjs', {
    CF_BASE_URL: baseUrl,
    CF_API_KEY: apiKey,
    CF_ORG_ID: t.org.id,
    CF_PROJECT_ID: lc.project.id,
    CF_SPEC_ID: specId,
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    const code = await Promise.race([
      child.exited,
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => {
          resolve('timeout');
        }, RUN_TIMEOUT_MS);
      }),
    ]);
    if (code === 'timeout') throw new Error(`run.mjs did not finish in ${String(RUN_TIMEOUT_MS)} ms`);
    return { code, out: child.out(), err: child.err() };
  } finally {
    clearTimeout(timer);
    child.kill();
  }
}

afterEach(async () => {
  for (const c of children.splice(0)) c.kill();
  await db.webhookDelivery.deleteMany();
  await db.webhookSubscription.deleteMany();
});
afterAll(async () => {
  for (const c of children.splice(0)) c.kill();
  await relay.stop();
  await consumer.stop({ graceSeconds: 2 });
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
  await h.close();
  await r.close();
});

const environmentStatuses = async (): Promise<string[]> =>
  (await db.environment.findMany({ where: { organizationId: t.org.id }, orderBy: { createdAt: 'asc' } })).map(
    (e) => e.status,
  );

describe('SDK example', () => {
  it('T-EVT-04: the example completes create, ready and delete on the simulated target (exit 0)', async () => {
    const { code, out, err } = await runExample();
    expect(code, `stdout:\n${out}\nstderr:\n${err}`).toBe(0);
    for (const n of [1, 2, 3, 4, 5, 6]) expect(out).toContain(`step ${String(n)}:`);
    expect(out).toContain('environment.deleted received');
    expect(await environmentStatuses()).toEqual(['deleted']);
    expect(out + err).not.toContain(apiKey);
  }, 150_000);

  it('T-EVT-04: exits 1 and prints no key when the key is wrong', async () => {
    const wrongKey = apiKey.slice(0, -4) + 'AAAA';
    const child = spawnScript('run.mjs', {
      CF_BASE_URL: baseUrl,
      CF_API_KEY: wrongKey,
      CF_ORG_ID: t.org.id,
      CF_PROJECT_ID: lc.project.id,
      CF_SPEC_ID: specId,
    });
    const code = await child.exited;
    expect(code).toBe(1);
    expect(child.out() + child.err()).not.toContain(wrongKey);
    expect(child.err()).toContain('failed:');
  }, 60_000);
});

describe('webhook receiver', () => {
  async function startReceiver(secret: string): Promise<{ child: Child; url: string }> {
    const child = spawnScript('webhook-receiver.mjs', { CF_WEBHOOK_SECRET: secret, CF_RECEIVER_PORT: '0' });
    const port = await waitFor(
      () => Promise.resolve(/listening on 127\.0\.0\.1:(\d+)/.exec(child.out())?.[1]),
      { timeoutMs: 30_000, intervalMs: 50 },
    );
    return { child, url: `http://127.0.0.1:${port}/hook` };
  }

  const post = async (url: string, body: string, signature: string): Promise<number> =>
    (
      await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CloudForge-Signature': signature },
        body,
      })
    ).status;

  it('T-EVT-04: verifies real deliveries from the dispatcher and refuses forged and stale ones (401)', async () => {
    const secret = `whsec_${newId()}`;
    const { child: receiver, url } = await startReceiver(secret);

    // A subscription to the receiver, and the real dispatcher delivering real domain events to it.
    await h.db.forOrg(t.org.id).webhooks.create({
      url,
      description: null,
      eventTypes: ['*'],
      secretCiphertext: TEST_SECRET_BOX.seal(secret),
      secretKeyVersion: 1,
      createdByUserId: null,
      createdByApiKeyId: null,
    });
    const dispatcher = createDispatcher({
      db: h.db,
      clock: h.clock,
      logger: h.deps.logger,
      random: () => 1,
      open: (sealed) => TEST_SECRET_BOX.open(sealed),
      allowLocalhost: true,
      databaseUrl: r.h.td.url,
      workerId: 'sdk-example-dispatcher',
      timing: { fanoutMs: 20, deliverMs: 20, electionRetryMs: 50 },
    });
    await dispatcher.start();
    try {
      const run = await runExample();
      expect(run.code, `stdout:\n${run.out}\nstderr:\n${run.err}`).toBe(0);
      await waitFor(
        () => Promise.resolve(receiver.out().includes('event environment.deleted') ? true : undefined),
        { timeoutMs: 30_000, intervalMs: 50 },
      );
    } finally {
      await dispatcher.stop();
    }

    // Real events were accepted: the receiver logged their types and refused nothing.
    const log = receiver.out();
    for (const type of ['environment.created', 'environment.ready', 'environment.deleted']) {
      expect(log).toContain(`event ${type}`);
    }
    expect(log).not.toContain('rejected');

    // Forged and stale deliveries are refused with 401. A fresh, correct one is accepted (control).
    const body = JSON.stringify({ id: 'x', type: 'environment.ready' });
    const now = Math.floor(Date.now() / 1000);
    const forged = `t=${String(now)},v1=${'0'.repeat(64)}`;
    const stale = signWebhook(secret, body, now - 301);
    expect(await post(url, body, forged)).toBe(401);
    expect(await post(url, body, stale)).toBe(401);
    expect(await post(url, body, signWebhook(secret, `${body} `, now))).toBe(401);
    expect(await post(url, body, signWebhook(secret, body, now))).toBe(200);
    expect(receiver.out()).not.toContain(secret);
  }, 180_000);
});
