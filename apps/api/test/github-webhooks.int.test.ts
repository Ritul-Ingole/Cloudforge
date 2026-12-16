import { createHash } from 'node:crypto';
import { noopEnvironmentIntents } from '@cloudforge/application';
import type { EnvironmentIntents } from '@cloudforge/application';
import {
  ZERO_SHA,
  installationPayload,
  installationRepositoriesPayload,
  pullRequestPayload,
  pushPayload,
  seedEnvironment,
  seedGithubOrg,
  signGithubBody,
} from '@cloudforge/test-utils';
import type { SeededGithubOrg } from '@cloudforge/test-utils';
import { newId } from '@cloudforge/core';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { createHarness } from './helpers/harness.js';

const SECRET = 'fake-webhook-secret-0123456789';
// The PEM header is assembled so no complete key block sits in the source.
const FAKE_PEM = ['-----BEGIN', 'PRIVATE KEY-----\nZmFrZQ==\n-----END', 'PRIVATE KEY-----'].join(' ');
const GITHUB_ENV = {
  GITHUB_APP_ENABLED: 'true',
  GITHUB_APP_ID: '123456',
  GITHUB_APP_SLUG: 'cloudforge-test',
  GITHUB_APP_CLIENT_ID: 'Iv1.fakeclientid',
  GITHUB_APP_CLIENT_SECRET: 'fake-client-secret-for-tests',
  GITHUB_APP_PRIVATE_KEY_BASE64: Buffer.from(FAKE_PEM).toString('base64'),
  GITHUB_WEBHOOK_SECRET: SECRET,
};
const MARKER = 'payload-marker-5d1c9e';
const SHA1 = '1'.repeat(40);
const SHA2 = '2'.repeat(40);
const SHA3 = '3'.repeat(40);

const h = await createHarness(GITHUB_ENV);
afterAll(async () => {
  await h.close();
});

type Spy = { calls: Parameters<EnvironmentIntents['requestDelete']>[]; intents: EnvironmentIntents };
function spyIntents(failOnCall?: number, beforeFail?: EnvironmentIntents['requestDelete']): Spy {
  const calls: Spy['calls'] = [];
  return {
    calls,
    intents: {
      async requestDelete(input, tx) {
        calls.push([input, tx]);
        if (failOnCall !== undefined && calls.length === failOnCall) throw new Error('intent store is down');
        await beforeFail?.(input, tx);
      },
    },
  };
}

let org: SeededGithubOrg;
let nextDelivery = 0;
const delivery = (): string => `delivery-${String(Date.now())}-${String(nextDelivery++)}`;

beforeEach(async () => {
  org = await seedGithubOrg(h.td.db);
});

const installationId = (): number => Number(org.installationId);
const repoRef = () => ({ id: Number(org.repository.providerRepoId), fullName: org.repository.fullName });
const env = (id: string) => h.td.db.environment.findUniqueOrThrow({ where: { id } });
const events = () =>
  h.td.db.domainEvent.findMany({ where: { organizationId: org.organizationId }, orderBy: { seq: 'asc' } });
const rowFor = (deliveryId: string) =>
  h.td.db.inboundWebhookDelivery.findUnique({
    where: { provider_deliveryId: { provider: 'github', deliveryId } },
  });

type Send = {
  event?: string;
  delivery?: string | null;
  signature?: string | null;
  secret?: string;
  contentType?: string;
  app?: ReturnType<typeof buildApp>;
  path?: string;
};
/** Sends `payload` as the exact bytes `raw` (signed over those bytes unless told otherwise). */
function send(
  payload: unknown,
  o: Send = {},
  raw = typeof payload === 'string' ? payload : JSON.stringify(payload),
) {
  const req = request(o.app ?? h.app)
    .post(o.path ?? '/v1/webhooks/github')
    .set('Content-Type', o.contentType ?? 'application/json');
  req.set('X-GitHub-Event', o.event ?? 'pull_request');
  if (o.delivery !== null) req.set('X-GitHub-Delivery', o.delivery ?? delivery());
  const signature = o.signature === undefined ? signGithubBody(o.secret ?? SECRET, raw) : o.signature;
  if (signature !== null) req.set('X-Hub-Signature-256', signature);
  return req.send(raw);
}

const prSync = (sha = SHA2, number = 7) =>
  pullRequestPayload('synchronize', {
    installationId: installationId(),
    repository: repoRef(),
    number,
    headSha: sha,
  });

describe('signature (T-SEC-07)', () => {
  it('T-SEC-07: a valid signature is processed with 202 accepted and recorded with its digest only', async () => {
    const e = await seedEnvironment(h.td.db, org, {
      refType: 'pull_request',
      refName: 'pr-7',
      pullRequestNumber: 7,
      latestCommitSha: SHA1,
    });
    const id = delivery();
    const raw = JSON.stringify({ ...prSync(), marker: MARKER });
    const res = await send(prSync(), { delivery: id }, raw);
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: 'accepted' });
    expect((await env(e.id)).latestCommitSha).toBe(SHA2);
    const row = await rowFor(id);
    expect(row).toMatchObject({
      provider: 'github',
      event: 'pull_request',
      action: 'synchronize',
      status: 'processed',
      organizationId: org.organizationId,
      errorCode: null,
      payloadDigest: createHash('sha256').update(raw).digest('hex'),
    });
    expect(JSON.stringify(row)).not.toContain(MARKER);
  });

  it.each([
    ['a missing signature', { signature: null }],
    ['an empty signature', { signature: '' }],
    ['a malformed signature', { signature: 'sha256=not-hex' }],
    ['the sha1 scheme', { signature: `sha1=${'a'.repeat(40)}` }],
    ['a signature made with the wrong secret', { secret: 'a-different-webhook-secret-0000' }],
  ])('T-SEC-07: %s gives 401 WEBHOOK_SIGNATURE_INVALID and records nothing', async (_name, o) => {
    const e = await seedEnvironment(h.td.db, org, {
      refType: 'pull_request',
      refName: 'pr-7',
      pullRequestNumber: 7,
      latestCommitSha: SHA1,
    });
    const rows = await h.td.db.inboundWebhookDelivery.count();
    const id = delivery();
    const res = await send(prSync(), { ...o, delivery: id });
    expect(res.status).toBe(401);
    expect((res.body as { error: { code: string } }).error.code).toBe('WEBHOOK_SIGNATURE_INVALID');
    expect(JSON.stringify(res.body)).not.toContain(SECRET);
    expect(await h.td.db.inboundWebhookDelivery.count()).toBe(rows);
    expect(await rowFor(id)).toBeNull();
    expect((await env(e.id)).latestCommitSha).toBe(SHA1);
    expect(await events()).toEqual([]);
  });

  it('verifies the exact raw bytes: whitespace-varied bodies need their own signature', async () => {
    const payload = prSync();
    const compact = JSON.stringify(payload);
    const pretty = JSON.stringify(payload, null, 4);
    const padded = `\r\n  ${compact}\n\n`;
    const e = await seedEnvironment(h.td.db, org, {
      refType: 'pull_request',
      refName: 'pr-7',
      pullRequestNumber: 7,
      latestCommitSha: SHA1,
    });
    for (const raw of [compact, pretty, padded]) {
      await h.td.db.environment.update({ where: { id: e.id }, data: { latestCommitSha: SHA1 } });
      expect((await send(payload, {}, raw)).status).toBe(202);
      expect((await env(e.id)).latestCommitSha).toBe(SHA2);
    }
    // A signature over the compact form does not cover the pretty-printed bytes.
    const res = await send(payload, { signature: signGithubBody(SECRET, compact) }, pretty);
    expect(res.status).toBe(401);
  });

  it('answers 503 GITHUB_NOT_CONFIGURED before looking at the signature when GitHub is disabled', async () => {
    const off = await createHarness({});
    try {
      const res = await send(prSync(), { app: off.app, signature: null });
      expect(res.status).toBe(503);
      expect((res.body as { error: { code: string } }).error.code).toBe('GITHUB_NOT_CONFIGURED');
    } finally {
      await off.close();
    }
  });

  it('checks in order: signature (401), delivery header (400), event header (400), JSON (400)', async () => {
    const rows = await h.td.db.inboundWebhookDelivery.count();
    const noDelivery = await send(prSync(), { delivery: null });
    expect(noDelivery.status).toBe(400);
    expect((noDelivery.body as { error: { code: string } }).error.code).toBe('VALIDATION_FAILED');
    // A bad signature wins over a missing delivery header.
    expect((await send(prSync(), { delivery: null, signature: null })).status).toBe(401);
    const badDelivery = await send(prSync(), { delivery: 'has spaces/and slash' });
    expect(badDelivery.status).toBe(400);
    const noEvent = await request(h.app)
      .post('/v1/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Delivery', delivery())
      .set('X-Hub-Signature-256', signGithubBody(SECRET, '{}'))
      .send('{}');
    expect(noEvent.status).toBe(400);
    const notJson = await send('this is not json', {});
    expect(notJson.status).toBe(400);
    const array = await send('[1,2]', {});
    expect(array.status).toBe(400);
    expect(await h.td.db.inboundWebhookDelivery.count()).toBe(rows);
  });
});

describe('request parsing', () => {
  it('accepts a body above 256 KiB (up to 1 MiB) on the webhook path', async () => {
    const big = { zen: 'x'.repeat(300_000) };
    const res = await send(big, { event: 'ping' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ignored' });
  });

  it('rejects a body over 1 MiB with 413 PAYLOAD_TOO_LARGE and records nothing', async () => {
    const rows = await h.td.db.inboundWebhookDelivery.count();
    const res = await send({ zen: 'x'.repeat(1_048_700) }, { event: 'ping' });
    expect(res.status).toBe(413);
    expect((res.body as { error: { code: string; message: string } }).error).toMatchObject({
      code: 'PAYLOAD_TOO_LARGE',
      message: 'The request body exceeds 1 MiB.',
    });
    expect(await h.td.db.inboundWebhookDelivery.count()).toBe(rows);
  });

  it('keeps the 256 KiB JSON parser on other routes', async () => {
    const res = await request(h.app)
      .post('/v1/auth/dev-login')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ email: 'x@y.test', pad: 'x'.repeat(300_000) }));
    expect(res.status).toBe(413);
    expect((res.body as { error: { message: string } }).error.message).toBe(
      'The request body exceeds 256 KiB.',
    );
  });

  it('keeps the 415 guard on other routes and applies it to the webhook route too', async () => {
    const other = await request(h.app)
      .post('/v1/auth/dev-login')
      .set('Content-Type', 'text/plain')
      .send('hello');
    expect(other.status).toBe(415);
    const rows = await h.td.db.inboundWebhookDelivery.count();
    const raw = JSON.stringify(prSync());
    const hook = await send(prSync(), { contentType: 'text/plain' }, raw);
    expect(hook.status).toBe(415);
    const form = await send(
      prSync(),
      { contentType: 'application/x-www-form-urlencoded' },
      `payload=${encodeURIComponent(raw)}`,
    );
    expect(form.status).toBe(415);
    expect(await h.td.db.inboundWebhookDelivery.count()).toBe(rows);
  });

  it.each(['/v1/webhooks/github/', '/V1/webhooks/GitHub', '/v1/webhooks/github?x=1'])(
    'applies the raw parser to the exact path only: %s',
    async (path) => {
      const e = await seedEnvironment(h.td.db, org, {
        refType: 'pull_request',
        refName: 'pr-7',
        pullRequestNumber: 7,
        latestCommitSha: SHA1,
      });
      const res = await send(prSync(), { path });
      // The exact path (with or without a query string) is processed; variants never get raw bytes.
      if (path.endsWith('?x=1')) {
        expect(res.status).toBe(202);
        expect((await env(e.id)).latestCommitSha).toBe(SHA2);
      } else {
        expect(res.status).toBe(401);
        expect((await env(e.id)).latestCommitSha).toBe(SHA1);
      }
    },
  );

  it('does not accept GET on the webhook path', async () => {
    expect((await request(h.app).get('/v1/webhooks/github')).status).toBe(404);
  });
});

describe('logs and error bodies', () => {
  it('never contain the webhook secret, the payload or the signature', async () => {
    h.logLines.length = 0;
    const raw = JSON.stringify({ ...prSync(), sender: { login: MARKER } });
    const good = await send(prSync(), {}, raw);
    const bad = await send(prSync(), { signature: `sha256=${'a'.repeat(64)}` }, raw);
    const broken = await send({ action: 'synchronize', marker: MARKER }, {});
    const output = [
      ...h.logLines,
      JSON.stringify(good.body),
      JSON.stringify(bad.body),
      JSON.stringify(broken.body),
    ].join('\n');
    expect(output).not.toContain(SECRET);
    expect(output).not.toContain(MARKER);
    expect(output).not.toContain(signGithubBody(SECRET, raw));
    expect(output).not.toContain('a'.repeat(64));
  });
});

describe('pull_request events', () => {
  it.each(['opened', 'reopened', 'synchronize'] as const)(
    '%s moves latest_commit_sha and records environment.update_available',
    async (action) => {
      const e = await seedEnvironment(h.td.db, org, {
        refType: 'pull_request',
        refName: 'pr-7',
        pullRequestNumber: 7,
        latestCommitSha: SHA1,
        currentCommitSha: SHA1,
      });
      const payload = pullRequestPayload(action, {
        installationId: installationId(),
        repository: repoRef(),
        number: 7,
        headSha: SHA2,
      });
      expect((await send(payload)).status).toBe(202);
      expect((await env(e.id)).latestCommitSha).toBe(SHA2);
      const recorded = await events();
      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toMatchObject({
        type: 'environment.update_available',
        subjectKind: 'environment',
        subjectId: e.id,
        environmentId: e.id,
        data: { environmentId: e.id, latestCommitSha: SHA2 },
      });
    },
  );

  it('only touches environments of that repository, number and ref type', async () => {
    const hit = await seedEnvironment(h.td.db, org, {
      refType: 'pull_request',
      refName: 'pr-7',
      pullRequestNumber: 7,
      latestCommitSha: SHA1,
    });
    const otherPr = await seedEnvironment(h.td.db, org, {
      refType: 'pull_request',
      refName: 'pr-8',
      pullRequestNumber: 8,
      latestCommitSha: SHA1,
    });
    const branch = await seedEnvironment(h.td.db, org, {
      refType: 'branch',
      refName: 'pr-7',
      latestCommitSha: SHA1,
    });
    const deleted = await seedEnvironment(h.td.db, org, {
      refType: 'pull_request',
      refName: 'pr-7b',
      pullRequestNumber: 7,
      latestCommitSha: SHA1,
      deletedAt: new Date(),
    });
    const other = await seedGithubOrg(h.td.db);
    const foreign = await seedEnvironment(h.td.db, other, {
      refType: 'pull_request',
      refName: 'pr-7',
      pullRequestNumber: 7,
      latestCommitSha: SHA1,
    });
    expect((await send(prSync())).status).toBe(202);
    expect((await env(hit.id)).latestCommitSha).toBe(SHA2);
    for (const untouched of [otherPr, branch, deleted, foreign]) {
      expect((await env(untouched.id)).latestCommitSha).toBe(SHA1);
    }
  });

  it('does not announce an update when the commit equals the deployed one, or when nothing changed', async () => {
    const deployed = await seedEnvironment(h.td.db, org, {
      refType: 'pull_request',
      refName: 'pr-7',
      pullRequestNumber: 7,
      latestCommitSha: SHA1,
      currentCommitSha: SHA2,
    });
    expect((await send(prSync(SHA2))).status).toBe(202);
    expect((await env(deployed.id)).latestCommitSha).toBe(SHA2);
    expect(await events()).toEqual([]);
    // Same head again under a new delivery ID: nothing changes, so the delivery is ignored.
    const again = await send(prSync(SHA2));
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ status: 'ignored' });
    expect(await events()).toEqual([]);
  });

  it('closed raises one delete intent per live environment inside the transaction', async () => {
    const a = await seedEnvironment(h.td.db, org, {
      refType: 'pull_request',
      refName: 'pr-7',
      pullRequestNumber: 7,
    });
    const b = await seedEnvironment(h.td.db, org, {
      refType: 'pull_request',
      refName: 'pr-7b',
      pullRequestNumber: 7,
    });
    await seedEnvironment(h.td.db, org, {
      refType: 'pull_request',
      refName: 'pr-7c',
      pullRequestNumber: 7,
      status: 'deleting',
    });
    await seedEnvironment(h.td.db, org, {
      refType: 'pull_request',
      refName: 'pr-7d',
      pullRequestNumber: 7,
      deletedAt: new Date(),
    });
    await seedEnvironment(h.td.db, org, { refType: 'pull_request', refName: 'pr-9', pullRequestNumber: 9 });
    const spy = spyIntents();
    const app = buildApp({ ...h.deps, environmentIntents: spy.intents });
    const closed = pullRequestPayload('closed', {
      installationId: installationId(),
      repository: repoRef(),
      number: 7,
      headSha: SHA2,
    });
    const res = await send(closed, { app });
    expect(res.status).toBe(202);
    expect(spy.calls.map(([input]) => input)).toEqual(
      [a.id, b.id].sort().map((environmentId) => ({
        organizationId: org.organizationId,
        environmentId,
        reason: 'pr_closed',
        actor: { type: 'github', id: null },
      })),
    );
    for (const [, tx] of spy.calls) expect(typeof (tx as { forOrg: unknown }).forOrg).toBe('function');
  });

  it('closed with the real no-op logs only the fixed text and ids', async () => {
    const e = await seedEnvironment(h.td.db, org, {
      refType: 'pull_request',
      refName: 'pr-7',
      pullRequestNumber: 7,
    });
    h.logLines.length = 0;
    const closed = {
      ...pullRequestPayload('closed', {
        installationId: installationId(),
        repository: repoRef(),
        number: 7,
        headSha: SHA2,
      }),
      marker: MARKER,
    };
    const app = buildApp({ ...h.deps, environmentIntents: noopEnvironmentIntents(h.deps.logger) });
    expect((await send(closed, { app })).status).toBe(202);
    const lines = h.logLines.filter((l) => l.includes('intent deferred: requires CF-053'));
    expect(lines).toHaveLength(1);
    const logged = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    expect(logged).toMatchObject({
      organizationId: org.organizationId,
      environmentId: e.id,
      reason: 'pr_closed',
      msg: 'intent deferred: requires CF-053',
    });
    expect(lines[0]).not.toContain(MARKER);
    expect((await env(e.id)).deleteRequestedAt).toBeNull();
  });

  it('is ignored for other actions, unknown repositories, unknown and deleted installations', async () => {
    await seedEnvironment(h.td.db, org, {
      refType: 'pull_request',
      refName: 'pr-7',
      pullRequestNumber: 7,
      latestCommitSha: SHA1,
    });
    const labeled = pullRequestPayload('labeled', {
      installationId: installationId(),
      repository: repoRef(),
      number: 7,
      headSha: SHA2,
    });
    const unknownRepo = pullRequestPayload('synchronize', {
      installationId: installationId(),
      repository: { id: 424242, fullName: 'x/y' },
      number: 7,
      headSha: SHA2,
    });
    const unknownInstall = pullRequestPayload('synchronize', {
      installationId: 99999999,
      repository: repoRef(),
      number: 7,
      headSha: SHA2,
    });
    for (const payload of [labeled, unknownRepo, unknownInstall]) {
      const res = await send(payload);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'ignored' });
    }
    await h.td.db.githubInstallation.update({
      where: { id: org.installationRowId },
      data: { deletedAt: new Date() },
    });
    expect((await send(prSync())).body).toEqual({ status: 'ignored' });
  });
});

describe('push events', () => {
  it('moves latest_commit_sha of branch environments and records the update event', async () => {
    const e = await seedEnvironment(h.td.db, org, {
      refType: 'branch',
      refName: 'feature/x',
      latestCommitSha: SHA1,
      currentCommitSha: SHA1,
    });
    const other = await seedEnvironment(h.td.db, org, {
      refType: 'branch',
      refName: 'main',
      latestCommitSha: SHA1,
    });
    const res = await send(
      pushPayload({
        installationId: installationId(),
        repository: repoRef(),
        ref: 'refs/heads/feature/x',
        after: SHA3,
      }),
      { event: 'push' },
    );
    expect(res.status).toBe(202);
    expect((await env(e.id)).latestCommitSha).toBe(SHA3);
    expect((await env(other.id)).latestCommitSha).toBe(SHA1);
    expect((await events()).map((x) => [x.type, x.subjectId, x.data])).toEqual([
      ['environment.update_available', e.id, { environmentId: e.id, latestCommitSha: SHA3 }],
    ]);
  });

  it('branch deletion only logs and changes nothing', async () => {
    const e = await seedEnvironment(h.td.db, org, {
      refType: 'branch',
      refName: 'gone',
      latestCommitSha: SHA1,
    });
    h.logLines.length = 0;
    const payload = pushPayload({
      installationId: installationId(),
      repository: repoRef(),
      ref: 'refs/heads/gone',
      after: ZERO_SHA,
    });
    const res = await send(payload, { event: 'push' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ignored' });
    expect((await env(e.id)).latestCommitSha).toBe(SHA1);
    expect(await events()).toEqual([]);
    expect(h.logLines.some((l) => l.includes('branch deleted; no action taken'))).toBe(true);
  });

  it('ignores tag pushes, unknown repositories and unknown installations', async () => {
    const tag = pushPayload({
      installationId: installationId(),
      repository: repoRef(),
      ref: 'refs/tags/v1',
      after: SHA3,
    });
    const unknownRepo = pushPayload({
      installationId: installationId(),
      repository: { id: 424242, fullName: 'x/y' },
      ref: 'refs/heads/main',
      after: SHA3,
    });
    const unknownInstall = pushPayload({
      installationId: 99999999,
      repository: repoRef(),
      ref: 'refs/heads/main',
      after: SHA3,
    });
    for (const payload of [tag, unknownRepo, unknownInstall]) {
      expect((await send(payload, { event: 'push' })).body).toEqual({ status: 'ignored' });
    }
  });
});

describe('installation events', () => {
  it('installation.deleted marks the installation, disconnects its repositories and leaves environments', async () => {
    const e = await seedEnvironment(h.td.db, org, {
      refType: 'branch',
      refName: 'main',
      latestCommitSha: SHA1,
    });
    const other = await seedGithubOrg(h.td.db);
    const res = await send(installationPayload('deleted', { installationId: installationId() }), {
      event: 'installation',
    });
    expect(res.status).toBe(202);
    expect(
      (await h.td.db.githubInstallation.findUniqueOrThrow({ where: { id: org.installationRowId } }))
        .deletedAt,
    ).not.toBeNull();
    expect(
      (await h.td.db.repository.findUniqueOrThrow({ where: { id: org.repository.id } })).disconnectedAt,
    ).not.toBeNull();
    expect((await env(e.id)).deletedAt).toBeNull();
    expect(
      (await h.td.db.repository.findUniqueOrThrow({ where: { id: other.repository.id } })).disconnectedAt,
    ).toBeNull();
    // Deleting again, or an installation we never linked, is ignored.
    expect(
      (
        await send(installationPayload('deleted', { installationId: installationId() }), {
          event: 'installation',
        })
      ).body,
    ).toEqual({ status: 'ignored' });
    expect(
      (await send(installationPayload('deleted', { installationId: 88888888 }), { event: 'installation' }))
        .body,
    ).toEqual({ status: 'ignored' });
  });

  it('installation.created is ignored whether or not the installation is known', async () => {
    for (const id of [installationId(), 88888888]) {
      const res = await send(installationPayload('created', { installationId: id }), {
        event: 'installation',
      });
      expect(res.body).toEqual({ status: 'ignored' });
    }
  });

  it('suspend sets and unsuspend clears suspended_at', async () => {
    const suspendedAt = async () =>
      (await h.td.db.githubInstallation.findUniqueOrThrow({ where: { id: org.installationRowId } }))
        .suspendedAt;
    expect(
      (
        await send(installationPayload('suspend', { installationId: installationId() }), {
          event: 'installation',
        })
      ).status,
    ).toBe(202);
    expect(await suspendedAt()).not.toBeNull();
    expect(
      (
        await send(installationPayload('unsuspend', { installationId: installationId() }), {
          event: 'installation',
        })
      ).status,
    ).toBe(202);
    expect(await suspendedAt()).toBeNull();
  });

  it('installation_repositories.removed disconnects only the named repositories', async () => {
    const second = await h.td.db.repository.create({
      data: {
        id: newId(),
        organizationId: org.organizationId,
        provider: 'github',
        githubInstallationId: org.installationRowId,
        providerRepoId: '777001',
        fullName: 'octo-org/second',
        defaultBranch: 'main',
      },
    });
    const removed = installationRepositoriesPayload('removed', {
      installationId: installationId(),
      repositories: [{ id: 777001, fullName: 'octo-org/second' }],
    });
    expect((await send(removed, { event: 'installation_repositories' })).status).toBe(202);
    expect(
      (await h.td.db.repository.findUniqueOrThrow({ where: { id: second.id } })).disconnectedAt,
    ).not.toBeNull();
    expect(
      (await h.td.db.repository.findUniqueOrThrow({ where: { id: org.repository.id } })).disconnectedAt,
    ).toBeNull();
    // Unknown repository, and the "added" action, are ignored.
    const unknown = installationRepositoriesPayload('removed', {
      installationId: installationId(),
      repositories: [{ id: 1, fullName: 'a/b' }],
    });
    expect((await send(unknown, { event: 'installation_repositories' })).body).toEqual({ status: 'ignored' });
    const added = installationRepositoriesPayload('added', {
      installationId: installationId(),
      repositories: [{ id: 2, fullName: 'a/c' }],
    });
    expect((await send(added, { event: 'installation_repositories' })).body).toEqual({ status: 'ignored' });
  });

  it('ignores ping and other events but still records them', async () => {
    const id = delivery();
    const res = await send({ zen: 'Keep it logically awesome.' }, { event: 'ping', delivery: id });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ignored' });
    expect(await rowFor(id)).toMatchObject({ event: 'ping', action: null, status: 'ignored' });
  });
});

describe('duplicate deliveries (T-SEC-08)', () => {
  it('T-SEC-08: the same delivery ID twice gives 200 duplicate and the side effects happen once', async () => {
    const e = await seedEnvironment(h.td.db, org, {
      refType: 'pull_request',
      refName: 'pr-7',
      pullRequestNumber: 7,
      latestCommitSha: SHA1,
    });
    const id = delivery();
    const first = await send(prSync(SHA2), { delivery: id });
    expect(first.status).toBe(202);
    // Even a changed head under the same delivery ID must not run again.
    const second = await send(prSync(SHA3), { delivery: id });
    expect(second.status).toBe(200);
    expect(second.body).toEqual({ status: 'duplicate' });
    expect((await env(e.id)).latestCommitSha).toBe(SHA2);
    expect(await events()).toHaveLength(1);
    expect(await h.td.db.inboundWebhookDelivery.count({ where: { deliveryId: id } })).toBe(1);
  });

  it('T-SEC-08: a processed delivery redelivered runs nothing, and neither does an ignored one', async () => {
    await seedEnvironment(h.td.db, org, { refType: 'pull_request', refName: 'pr-7', pullRequestNumber: 7 });
    const spy = spyIntents();
    const app = buildApp({ ...h.deps, environmentIntents: spy.intents });
    const closed = pullRequestPayload('closed', {
      installationId: installationId(),
      repository: repoRef(),
      number: 7,
      headSha: SHA2,
    });
    const id = delivery();
    expect((await send(closed, { app, delivery: id })).status).toBe(202);
    expect((await send(closed, { app, delivery: id })).body).toEqual({ status: 'duplicate' });
    expect(spy.calls).toHaveLength(1);

    const ignoredId = delivery();
    expect((await send({ zen: 'x' }, { event: 'ping', delivery: ignoredId })).body).toEqual({
      status: 'ignored',
    });
    expect((await send({ zen: 'x' }, { event: 'ping', delivery: ignoredId })).body).toEqual({
      status: 'duplicate',
    });
  });

  it('T-SEC-08: two concurrent deliveries with the same ID are processed exactly once', async () => {
    const e = await seedEnvironment(h.td.db, org, {
      refType: 'pull_request',
      refName: 'pr-7',
      pullRequestNumber: 7,
      latestCommitSha: SHA1,
    });
    const id = delivery();
    const results = await Promise.all(Array.from({ length: 6 }, () => send(prSync(SHA2), { delivery: id })));
    const statuses = results
      .map((r) => `${String(r.status)} ${(r.body as { status: string }).status}`)
      .sort();
    expect(statuses).toEqual([
      '200 duplicate',
      '200 duplicate',
      '200 duplicate',
      '200 duplicate',
      '200 duplicate',
      '202 accepted',
    ]);
    expect((await env(e.id)).latestCommitSha).toBe(SHA2);
    expect(await events()).toHaveLength(1);
    expect(await h.td.db.inboundWebhookDelivery.count({ where: { deliveryId: id } })).toBe(1);
  });

  it('concurrent closed deliveries with the same ID call the intents port once per environment', async () => {
    await seedEnvironment(h.td.db, org, { refType: 'pull_request', refName: 'pr-7', pullRequestNumber: 7 });
    const spy = spyIntents();
    const app = buildApp({ ...h.deps, environmentIntents: spy.intents });
    const closed = pullRequestPayload('closed', {
      installationId: installationId(),
      repository: repoRef(),
      number: 7,
      headSha: SHA2,
    });
    const id = delivery();
    await Promise.all(Array.from({ length: 4 }, () => send(closed, { app, delivery: id })));
    expect(spy.calls).toHaveLength(1);
  });
});

describe('failures', () => {
  it('a payload missing required fields is recorded as failed (payload_invalid) with 202', async () => {
    const e = await seedEnvironment(h.td.db, org, {
      refType: 'pull_request',
      refName: 'pr-7',
      pullRequestNumber: 7,
      latestCommitSha: SHA1,
    });
    const id = delivery();
    const broken = {
      action: 'synchronize',
      number: 7,
      installation: { id: installationId() },
      repository: { id: 1 },
      marker: MARKER,
    };
    const res = await send(broken, { delivery: id });
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: 'accepted' });
    expect(await rowFor(id)).toMatchObject({
      status: 'failed',
      errorCode: 'payload_invalid',
      event: 'pull_request',
      action: 'synchronize',
    });
    expect((await env(e.id)).latestCommitSha).toBe(SHA1);
  });

  it('a processing error rolls everything back, then records the delivery as failed with 202', async () => {
    const a = await seedEnvironment(h.td.db, org, {
      refType: 'pull_request',
      refName: 'pr-7',
      pullRequestNumber: 7,
      latestCommitSha: SHA1,
    });
    const b = await seedEnvironment(h.td.db, org, {
      refType: 'pull_request',
      refName: 'pr-7b',
      pullRequestNumber: 7,
      latestCommitSha: SHA1,
    });
    // The first call writes through the transaction, the second fails: the write must be undone.
    const spy = spyIntents(2, async (input, tx) => {
      await tx.forOrg(input.organizationId).environments.setLatestCommit(input.environmentId, SHA3);
    });
    const app = buildApp({ ...h.deps, environmentIntents: spy.intents });
    const closed = pullRequestPayload('closed', {
      installationId: installationId(),
      repository: repoRef(),
      number: 7,
      headSha: SHA2,
    });
    const id = delivery();
    h.logLines.length = 0;
    const res = await send(closed, { app, delivery: id });
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: 'accepted' });
    expect(spy.calls).toHaveLength(2);
    for (const e of [a, b]) expect((await env(e.id)).latestCommitSha).toBe(SHA1);
    expect(await events()).toEqual([]);
    expect(await rowFor(id)).toMatchObject({
      status: 'failed',
      errorCode: 'processing_error',
      organizationId: null,
    });
    expect(await h.td.db.inboundWebhookDelivery.count({ where: { deliveryId: id } })).toBe(1);
    const logged = h.logLines.join('\n');
    expect(logged).not.toContain('intent store is down');
    expect(logged).toContain('github webhook processing failed');
  });

  it('a failed delivery redelivered after the cause is fixed is processed on the same row', async () => {
    const e = await seedEnvironment(h.td.db, org, {
      refType: 'pull_request',
      refName: 'pr-7',
      pullRequestNumber: 7,
    });
    const broken = spyIntents(1);
    const closed = pullRequestPayload('closed', {
      installationId: installationId(),
      repository: repoRef(),
      number: 7,
      headSha: SHA2,
    });
    const id = delivery();
    expect(
      (await send(closed, { app: buildApp({ ...h.deps, environmentIntents: broken.intents }), delivery: id }))
        .status,
    ).toBe(202);
    const failed = await rowFor(id);
    expect(failed).toMatchObject({ status: 'failed', errorCode: 'processing_error' });

    const fixed = spyIntents();
    const redelivery = await send(closed, {
      app: buildApp({ ...h.deps, environmentIntents: fixed.intents }),
      delivery: id,
    });
    expect(redelivery.status).toBe(202);
    expect(fixed.calls.map(([input]) => input.environmentId)).toEqual([e.id]);
    const after = await rowFor(id);
    expect(after).toMatchObject({
      id: failed?.id,
      status: 'processed',
      errorCode: null,
      organizationId: org.organizationId,
    });
    expect(after?.processedAt).not.toBeNull();
    expect(await h.td.db.inboundWebhookDelivery.count({ where: { deliveryId: id } })).toBe(1);

    // A third delivery of the same ID is now a duplicate.
    expect(
      (await send(closed, { app: buildApp({ ...h.deps, environmentIntents: fixed.intents }), delivery: id }))
        .body,
    ).toEqual({ status: 'duplicate' });
    expect(fixed.calls).toHaveLength(1);
  });

  it('a failed delivery that fails again stays failed on the same row', async () => {
    await seedEnvironment(h.td.db, org, { refType: 'pull_request', refName: 'pr-7', pullRequestNumber: 7 });
    const closed = pullRequestPayload('closed', {
      installationId: installationId(),
      repository: repoRef(),
      number: 7,
      headSha: SHA2,
    });
    const id = delivery();
    const app = buildApp({ ...h.deps, environmentIntents: spyIntents(1).intents });
    await send(closed, { app, delivery: id });
    const first = await rowFor(id);
    const again = await send(closed, {
      app: buildApp({ ...h.deps, environmentIntents: spyIntents(1).intents }),
      delivery: id,
    });
    expect(again.status).toBe(202);
    const second = await rowFor(id);
    expect(second).toMatchObject({ id: first?.id, status: 'failed', errorCode: 'processing_error' });
    expect(second?.processedAt?.getTime()).toBeGreaterThanOrEqual(first?.processedAt?.getTime() ?? 0);
    expect(await h.td.db.inboundWebhookDelivery.count({ where: { deliveryId: id } })).toBe(1);
  });

  it('two concurrent redeliveries of a failed delivery process it once', async () => {
    await seedEnvironment(h.td.db, org, { refType: 'pull_request', refName: 'pr-7', pullRequestNumber: 7 });
    const closed = pullRequestPayload('closed', {
      installationId: installationId(),
      repository: repoRef(),
      number: 7,
      headSha: SHA2,
    });
    const id = delivery();
    await send(closed, {
      app: buildApp({ ...h.deps, environmentIntents: spyIntents(1).intents }),
      delivery: id,
    });
    const fixed = spyIntents();
    const app = buildApp({ ...h.deps, environmentIntents: fixed.intents });
    const results = await Promise.all(Array.from({ length: 5 }, () => send(closed, { app, delivery: id })));
    expect(results.filter((r) => r.status === 202)).toHaveLength(1);
    expect(results.filter((r) => r.status === 200)).toHaveLength(4);
    expect(fixed.calls).toHaveLength(1);
    expect(await rowFor(id)).toMatchObject({ status: 'processed' });
  });
});
