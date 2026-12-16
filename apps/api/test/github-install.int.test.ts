import { newId } from '@cloudforge/core';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { WEB_ORIGIN } from './helpers/harness.js';
import { createRepoHarness } from './helpers/repos.js';
import type { Agent } from './helpers/harness.js';

const r = await createRepoHarness('gi');
const { h, t, fake } = r;
const off = await createRepoHarness('gioff', { github: false });

afterAll(async () => {
  await r.close();
  await off.close();
});

const SECRET_MARKERS = [/ghs_/, /-----BEGIN/, /eyJ[\w-]{10,}\.[\w-]{10,}\./];

beforeEach(() => {
  fake.clearRoutes();
  fake.requests.length = 0;
  fake.state.repositories = [];
});

async function installState(agent: Agent = t.owner.agent): Promise<{ state: string; url: URL }> {
  const res = await agent.call('post', r.orgPath('/github/install-links'));
  expect(res.status).toBe(200);
  const url = new URL((res.body as { installUrl: string }).installUrl);
  return { state: url.searchParams.get('state') ?? '', url };
}

function setup(agent: Agent, params: Record<string, string>) {
  return agent.call('get', `/v1/github/setup?${new URLSearchParams(params).toString()}`);
}

const orgSlug = t.org.slug;
const settings = (query: string) => `${WEB_ORIGIN}/o/${orgSlug}/settings/github?${query}`;
const installationCalls = () => fake.requests.filter((q) => q.path.startsWith('/app/installations/'));
const rows = () => h.td.db.githubInstallation.count({ where: { organizationId: t.org.id } });

describe('GET /v1/github/app and the install link', () => {
  it('reports the app slug to any signed-in user and never a credential', async () => {
    const res = await t.viewer.agent.call('get', '/v1/github/app');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ enabled: true, appSlug: 'cloudforge-test' });
    expect((await request(h.app).get('/v1/github/app')).status).toBe(401);
    const disabled = await off.t.viewer.agent.call('get', '/v1/github/app');
    expect(disabled.body).toEqual({ enabled: false, appSlug: null });
  });

  it('gives owners and admins a signed link whose state binds org, user and a 10 minute expiry', async () => {
    for (const agent of [t.owner.agent, t.admin.agent]) {
      const { url, state } = await installState(agent);
      expect(`${url.origin}${url.pathname}`).toBe(
        'https://github.com/apps/cloudforge-test/installations/new',
      );
      const [body, signature] = state.split('.');
      expect(signature).toMatch(/^[\w-]{43}$/);
      const payload = JSON.parse(Buffer.from(body ?? '', 'base64url').toString('utf8')) as Record<
        string,
        unknown
      >;
      expect(Object.keys(payload).sort()).toEqual(['exp', 'kind', 'nonce', 'orgId', 'userId']);
      expect(payload['kind']).toBe('github-install');
      expect(payload['orgId']).toBe(t.org.id);
      expect(payload['exp']).toBe(Math.floor(h.clock.now().getTime() / 1000) + 600);
    }
  });

  it('refuses developers, viewers and API keys, and strangers get 404', async () => {
    for (const agent of [t.developer.agent, t.viewer.agent]) {
      expect((await agent.call('post', r.orgPath('/github/install-links'))).status).toBe(403);
    }
    const key = await t.apiKeySecret();
    const res = await request(h.app)
      .post(r.orgPath('/github/install-links'))
      .set('Authorization', `Bearer ${key}`);
    expect(res.status).toBe(403);
    expect((await t.stranger.agent.call('post', r.orgPath('/github/install-links'))).status).toBe(404);
  });

  it('answers 503 GITHUB_NOT_CONFIGURED when GitHub is disabled', async () => {
    const res = await off.t.owner.agent.call('post', off.orgPath('/github/install-links'));
    expect(res.status).toBe(503);
    expect((res.body as { error: { code: string } }).error.code).toBe('GITHUB_NOT_CONFIGURED');
  });
});

describe('GET /v1/github/setup', () => {
  it('links the installation, audits it, and redirects to the organization settings', async () => {
    const { state } = await installState();
    const res = await setup(t.owner.agent, { installation_id: '424242', setup_action: 'install', state });
    expect(res.status).toBe(302);
    expect(res.headers['location']).toBe(settings('installed=1'));
    const row = await h.td.db.githubInstallation.findFirstOrThrow({ where: { installationId: 424242n } });
    expect(row).toMatchObject({
      organizationId: t.org.id,
      accountLogin: 'octo-org',
      accountType: 'Organization',
      repositorySelection: 'selected',
      deletedAt: null,
    });
    const audit = await t.audit('github.installation_linked');
    expect(audit).toHaveLength(1);
    expect(audit[0]?.metadata).toMatchObject({
      installationId: '424242',
      accountLogin: 'octo-org',
      created: true,
    });
    // Only the app JWT is used to read the installation; no installation token is minted.
    expect(installationCalls().map((q) => q.path)).toEqual(['/app/installations/424242']);

    const list = await t.viewer.agent.call('get', r.orgPath('/github/installations'));
    expect(list.status).toBe(200);
    expect(list.body).toEqual([
      {
        id: row.id,
        installationId: 424242,
        accountLogin: 'octo-org',
        accountType: 'Organization',
        repositorySelection: 'selected',
        suspendedAt: null,
      },
    ]);
  });

  it('accepts setup_action=update and refreshes the same row', async () => {
    const { state } = await installState();
    await setup(t.owner.agent, { installation_id: '424243', setup_action: 'install', state });
    const again = await setup(t.admin.agent, {
      installation_id: '424243',
      setup_action: 'update',
      state: (await installState(t.admin.agent)).state,
    });
    expect(again.headers['location']).toBe(settings('installed=1'));
    expect(await h.td.db.githubInstallation.count({ where: { installationId: 424243n } })).toBe(1);
    const audits = await t.audit('github.installation_linked');
    expect(audits.at(-1)?.metadata).toMatchObject({ created: false });
  });

  it('sends a missing, malformed or tampered state to sign-in and records nothing', async () => {
    const before = await rows();
    const { state } = await installState();
    const [body = '', signature = ''] = state.split('.');
    const flipped = `${body}.${signature.slice(0, -1)}${signature.endsWith('A') ? 'B' : 'A'}`;
    const forgedBody = Buffer.from(
      JSON.stringify({
        kind: 'github-install',
        orgId: t.otherOrg.id,
        userId: t.owner.id,
        nonce: 'n',
        exp: 4102444800,
      }),
    ).toString('base64url');
    for (const bad of [
      undefined,
      '',
      'garbage',
      body,
      flipped,
      `${forgedBody}.${signature}`,
      `${state}.extra`,
    ]) {
      const params: Record<string, string> = { installation_id: '555001', setup_action: 'install' };
      if (bad !== undefined) params['state'] = bad;
      const res = await setup(t.owner.agent, params);
      expect(res.status).toBe(302);
      expect(res.headers['location']).toBe(`${WEB_ORIGIN}/sign-in`);
    }
    expect(await rows()).toBe(before);
    expect(installationCalls()).toEqual([]);
  });

  it('sends an expired state to sign-in', async () => {
    const { state } = await installState();
    h.clock.advance(601_000);
    const res = await setup(t.owner.agent, { installation_id: '555002', setup_action: 'install', state });
    expect(res.headers['location']).toBe(`${WEB_ORIGIN}/sign-in`);
    expect(await h.td.db.githubInstallation.count({ where: { installationId: 555002n } })).toBe(0);
    h.clock.advance(-601_000);
  });

  it('sends another user, and a visitor without a session, to sign-in', async () => {
    const { state } = await installState(t.owner.agent);
    const other = await setup(t.admin.agent, { installation_id: '555003', setup_action: 'install', state });
    expect(other.headers['location']).toBe(`${WEB_ORIGIN}/sign-in`);
    const anonymous = await request(h.app)
      .get('/v1/github/setup')
      .query({ installation_id: '555003', setup_action: 'install', state });
    expect(anonymous.status).toBe(302);
    expect(anonymous.headers['location']).toBe(`${WEB_ORIGIN}/sign-in`);
    expect(installationCalls()).toEqual([]);
    // An API key is not a session user.
    const key = await t.apiKeySecret();
    const viaKey = await request(h.app)
      .get('/v1/github/setup')
      .query({ installation_id: '555003', setup_action: 'install', state })
      .set('Authorization', `Bearer ${key}`);
    expect(viaKey.headers['location']).toBe(`${WEB_ORIGIN}/sign-in`);
  });

  it('redirects with error=forbidden when the user no longer holds github.manage, and to sign-in when no longer a member', async () => {
    const { state } = await installState(t.admin.agent);
    await h.td.db.membership.update({
      where: { organizationId_userId: { organizationId: t.org.id, userId: t.admin.id } },
      data: { role: 'developer' },
    });
    const demoted = await setup(t.admin.agent, { installation_id: '555004', setup_action: 'install', state });
    expect(demoted.headers['location']).toBe(settings('error=forbidden'));
    await h.td.db.membership.update({
      where: { organizationId_userId: { organizationId: t.org.id, userId: t.admin.id } },
      data: { role: 'admin' },
    });
    expect(await h.td.db.githubInstallation.count({ where: { installationId: 555004n } })).toBe(0);

    const second = await installState(t.admin.agent);
    await h.td.db.membership.delete({
      where: { organizationId_userId: { organizationId: t.org.id, userId: t.admin.id } },
    });
    const removed = await setup(t.admin.agent, {
      installation_id: '555004',
      setup_action: 'install',
      state: second.state,
    });
    expect(removed.headers['location']).toBe(`${WEB_ORIGIN}/sign-in`);
    await h.td.db.membership.create({
      data: { organizationId: t.org.id, userId: t.admin.id, role: 'admin' },
    });
  });

  it('rejects a setup_action other than install or update, and a bad installation_id, without any lookup', async () => {
    const { state } = await installState();
    const before = await rows();
    for (const setup_action of ['request', 'delete', '', 'INSTALL']) {
      const res = await setup(t.owner.agent, { installation_id: '555005', setup_action, state });
      expect(res.headers['location']).toBe(settings('error=github_unavailable'));
    }
    const missingAction = await t.owner.agent.call(
      'get',
      `/v1/github/setup?installation_id=555005&state=${encodeURIComponent(state)}`,
    );
    expect(missingAction.headers['location']).toBe(settings('error=github_unavailable'));
    for (const installation_id of ['0', '-1', 'abc', '1.5', '1e3', '9'.repeat(17), '', ' 5', '05']) {
      const res = await setup(t.owner.agent, { installation_id, setup_action: 'install', state });
      expect(res.headers['location']).toBe(settings('error=github_unavailable'));
    }
    expect(await rows()).toBe(before);
    expect(installationCalls()).toEqual([]);
  });

  it('redirects with error=conflict, changing nothing, when another organization owns the installation', async () => {
    await h.td.db.githubInstallation.create({
      data: {
        id: newId(),
        organizationId: t.otherOrg.id,
        installationId: 777001n,
        accountLogin: 'someone-else',
        accountType: 'Organization',
        repositorySelection: 'all',
        permissions: {},
      },
    });
    const { state } = await installState();
    const res = await setup(t.owner.agent, { installation_id: '777001', setup_action: 'install', state });
    expect(res.headers['location']).toBe(settings('error=conflict'));
    const row = await h.td.db.githubInstallation.findUniqueOrThrow({ where: { installationId: 777001n } });
    expect(row).toMatchObject({ organizationId: t.otherOrg.id, accountLogin: 'someone-else' });
    expect(await rows()).toBe(
      await h.td.db.githubInstallation.count({ where: { organizationId: t.org.id } }),
    );
    expect(installationCalls()).toEqual([]);
  });

  it('redirects with error=github_unavailable when GitHub cannot return the installation', async () => {
    fake.route('GET', /^\/app\/installations\/\d+$/, { status: 500, json: { message: 'boom ghs_leak' } });
    const { state } = await installState();
    const res = await setup(t.owner.agent, { installation_id: '555006', setup_action: 'install', state });
    expect(res.headers['location']).toBe(settings('error=github_unavailable'));
    expect(await h.td.db.githubInstallation.count({ where: { installationId: 555006n } })).toBe(0);
    expect(res.headers['location']).not.toContain('boom');
  });

  it('sends everything to sign-in when GitHub is disabled, because no valid state can exist', async () => {
    expect(off.h.deps.repoProvider.github).toBeNull();
    const res = await off.t.owner.agent.call(
      'get',
      '/v1/github/setup?installation_id=5&setup_action=install&state=x',
    );
    expect(res.status).toBe(302);
    expect(res.headers['location']).toBe(`${WEB_ORIGIN}/sign-in`);
  });

  it('builds redirects only from fixed paths and the slug in the database, never from the query string', async () => {
    const { state } = await installState();
    const res = await setup(t.owner.agent, {
      installation_id: '555007',
      setup_action: 'install',
      state,
      returnTo: 'https://evil.example/x',
      redirect_uri: '//evil.example',
      next: 'https://evil.example',
      slug: 'evil',
    });
    const location = String(res.headers['location']);
    expect(location).toBe(settings('installed=1'));
    expect(location).not.toContain('evil');
    const bad = await setup(t.owner.agent, {
      installation_id: 'x',
      setup_action: 'install',
      state,
      returnTo: 'https://evil.example',
    });
    expect(String(bad.headers['location'])).toBe(settings('error=github_unavailable'));
  });

  it('keeps install states and sign-in states apart in both directions', async () => {
    const install = await installState();
    // An install state offered to the sign-in callback is rejected.
    const start = await request(h.app).get('/v1/auth/github/start');
    const nonce = /cf_oauth_state=([^;]+)/.exec(String(start.headers['set-cookie']))?.[1] ?? '';
    const callback = await request(h.app)
      .get('/v1/auth/github/callback')
      .query({ code: 'any-code', state: install.state })
      .set('Cookie', `cf_oauth_state=${nonce}`);
    expect(callback.status).toBe(302);
    expect(callback.headers['location']).toBe(`${WEB_ORIGIN}/sign-in?error=state_invalid`);

    // A sign-in state offered to the setup callback is rejected.
    const loginState = new URL(String(start.headers['location'])).searchParams.get('state') ?? '';
    expect(loginState).not.toBe('');
    const res = await setup(t.owner.agent, {
      installation_id: '555008',
      setup_action: 'install',
      state: loginState,
    });
    expect(res.headers['location']).toBe(`${WEB_ORIGIN}/sign-in`);
    expect(await h.td.db.githubInstallation.count({ where: { installationId: 555008n } })).toBe(0);
  });

  it('puts no token, key or JWT in any response, redirect, audit row or log line', async () => {
    h.logLines.length = 0;
    const { state, url } = await installState();
    const res = await setup(t.owner.agent, { installation_id: '555009', setup_action: 'install', state });
    const list = await t.owner.agent.call('get', r.orgPath('/github/installations'));
    const audit = JSON.stringify(await t.audit('github.installation_linked'));
    const output = [
      url.toString().replace(state, ''),
      String(res.headers['location']),
      JSON.stringify(list.body),
      audit,
      ...h.logLines,
    ].join('\n');
    for (const marker of SECRET_MARKERS) expect(output).not.toMatch(marker);
    expect(output).not.toContain(r.privateKey);
  });
});

describe('installations and candidate repositories', () => {
  async function linked(id: string): Promise<string> {
    const { state } = await installState();
    await setup(t.owner.agent, { installation_id: id, setup_action: 'install', state });
    return (await h.td.db.githubInstallation.findFirstOrThrow({ where: { installationId: BigInt(id) } })).id;
  }
  const repos = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      id: 1000 + i,
      full_name: `octo-org/repo-${String(i)}`,
      private: i % 2 === 0,
      default_branch: 'main',
      archived: false,
    }));

  it('pages candidates with the provider cursor and marks connected ones', async () => {
    const id = await linked('600001');
    fake.state.repositories = repos(5);
    const first = await t.admin.agent.call(
      'get',
      r.orgPath(`/github/installations/${id}/repositories?limit=2`),
    );
    expect(first.status).toBe(200);
    const page = first.body as {
      items: { providerRepoId: string; alreadyConnected: boolean }[];
      nextCursor: string | null;
    };
    expect(page.items.map((i) => i.providerRepoId)).toEqual(['1000', '1001']);
    expect(page.items[0]).toEqual({
      providerRepoId: '1000',
      fullName: 'octo-org/repo-0',
      private: true,
      defaultBranch: 'main',
      alreadyConnected: false,
    });
    expect(page.nextCursor).not.toBeNull();

    const connect = await t.owner.agent.call('post', r.orgPath('/repositories'), {
      provider: 'github',
      installationRecordId: id,
      providerRepoId: '1001',
    });
    expect(connect.status).toBe(201);

    const again = await t.admin.agent.call(
      'get',
      r.orgPath(`/github/installations/${id}/repositories?limit=2`),
    );
    const flags = (again.body as typeof page).items.map((i) => [i.providerRepoId, i.alreadyConnected]);
    expect(flags).toEqual([
      ['1000', false],
      ['1001', true],
    ]);

    const second = await t.admin.agent.call(
      'get',
      r.orgPath(
        `/github/installations/${id}/repositories?limit=2&cursor=${encodeURIComponent(page.nextCursor ?? '')}`,
      ),
    );
    expect((second.body as typeof page).items.map((i) => i.providerRepoId)).toEqual(['1002', '1003']);
    const last = await t.admin.agent.call(
      'get',
      r.orgPath(
        `/github/installations/${id}/repositories?limit=2&cursor=${encodeURIComponent((second.body as typeof page).nextCursor ?? '')}`,
      ),
    );
    expect((last.body as typeof page).items.map((i) => i.providerRepoId)).toEqual(['1004']);
    expect((last.body as typeof page).nextCursor).toBeNull();
  });

  it('is limited to people who can connect repositories', async () => {
    const id = await linked('600002');
    for (const agent of [t.developer.agent, t.viewer.agent]) {
      expect((await agent.call('get', r.orgPath(`/github/installations/${id}/repositories`))).status).toBe(
        403,
      );
    }
  });

  it('T-SEC-01: an installation record of another organization is 404, in both directions', async () => {
    const id = await linked('600003');
    const foreign = newId();
    await h.td.db.githubInstallation.create({
      data: {
        id: foreign,
        organizationId: t.otherOrg.id,
        installationId: 600099n,
        accountLogin: 'x',
        accountType: 'User',
        repositorySelection: 'all',
        permissions: {},
      },
    });
    expect(
      (await t.owner.agent.call('get', r.orgPath(`/github/installations/${foreign}/repositories`))).status,
    ).toBe(404);
    expect(
      (
        await t.stranger.agent.call(
          'get',
          `/v1/orgs/${t.otherOrg.id}/github/installations/${id}/repositories`,
        )
      ).status,
    ).toBe(404);
    expect((await t.stranger.agent.call('get', r.orgPath('/github/installations'))).status).toBe(404);
    const ownList = await t.stranger.agent.call('get', `/v1/orgs/${t.otherOrg.id}/github/installations`);
    const ownIds = (ownList.body as { id: string }[]).map((i) => i.id);
    expect(ownIds).toContain(foreign);
    expect(ownIds).not.toContain(id);
    expect(
      (await t.owner.agent.call('get', r.orgPath('/github/installations/not-a-uuid/repositories'))).status,
    ).toBe(400);
  });

  it('maps GitHub failures to 502 and 503 without leaking details', async () => {
    const id = await linked('600004');
    fake.route('GET', '/installation/repositories', { status: 500, json: { message: 'internal ghs_leak' } });
    const down = await t.owner.agent.call('get', r.orgPath(`/github/installations/${id}/repositories`));
    expect(down.status).toBe(502);
    expect((down.body as { error: { code: string } }).error.code).toBe('GITHUB_UNAVAILABLE');
    fake.clearRoutes();
    fake.route('GET', '/installation/repositories', {
      status: 429,
      headers: { 'retry-after': '30' },
      json: {},
    });
    const limited = await t.owner.agent.call('get', r.orgPath(`/github/installations/${id}/repositories`));
    expect(limited.status).toBe(503);
    expect((limited.body as { error: { code: string } }).error.code).toBe('GITHUB_RATE_LIMITED');
    expect(JSON.stringify([down.body, limited.body])).not.toContain('ghs_');
  });

  it('answers 503 for candidates when GitHub is disabled', async () => {
    const res = await off.t.owner.agent.call(
      'get',
      off.orgPath(`/github/installations/${newId()}/repositories`),
    );
    expect(res.status).toBe(503);
    const installs = await off.t.owner.agent.call('get', off.orgPath('/github/installations'));
    expect(installs.body).toEqual([]);
  });
});
