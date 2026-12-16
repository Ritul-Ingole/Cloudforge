import { newId } from '@cloudforge/core';
import { createFixtureSource } from '@cloudforge/repo-intel';
import { seedEnvironment } from '@cloudforge/test-utils';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { seedDatabase } from '../../../packages/db/prisma/seed.js';
import { FIXTURES_DIR, createRepoHarness } from './helpers/repos.js';
import type { Agent } from './helpers/harness.js';

const r = await createRepoHarness('rp');
const { h, t, fake } = r;
const noFixtures = await createRepoHarness('rpnf', { fixtures: false });
const noGithub = await createRepoHarness('rpng', { github: false });

afterAll(async () => {
  await Promise.all([r.close(), noFixtures.close(), noGithub.close()]);
});

const FIXTURE_LABEL = 'Local fixture — not connected to GitHub';

beforeEach(() => {
  fake.clearRoutes();
  fake.requests.length = 0;
  fake.state.repositories = [];
  fake.state.branches = {};
  fake.state.pulls = {};
});

type Repo = {
  id: string;
  provider: string;
  fullName: string;
  defaultBranch: string;
  isPrivate: boolean;
  trustedForBuild: boolean;
  connectionLabel: string;
  createdAt: string;
  disconnectedAt: string | null;
};

const events = (type: string) =>
  h.td.db.domainEvent.findMany({ where: { organizationId: t.org.id, type }, orderBy: { seq: 'asc' } });

async function connectFixture(name: string, agent: Agent = t.owner.agent, path = r.orgPath('/repositories')) {
  return agent.call('post', path, { provider: 'local_fixture', fixtureName: name });
}

/** Connects a fixture, or returns the repository when an earlier test already connected it. */
async function fixtureRepo(
  name: string,
  agent: Agent = t.owner.agent,
  path = r.orgPath('/repositories'),
): Promise<Repo> {
  const res = await connectFixture(name, agent, path);
  if (res.status === 201) return res.body as Repo;
  const list = await agent.call('get', `${path}?includeDisconnected=true&limit=100`);
  const found = (list.body as { items: Repo[] }).items.find((i) => i.fullName === `fixtures/${name}`);
  if (found === undefined) throw new Error(`fixture ${name} could not be connected: ${String(res.status)}`);
  return found;
}

let installSeq = 800000;
async function linkInstallation(org = t.org.id): Promise<{ id: string; installationId: number }> {
  installSeq += 1;
  const id = newId();
  await h.td.db.githubInstallation.create({
    data: {
      id,
      organizationId: org,
      installationId: BigInt(installSeq),
      accountLogin: 'octo-org',
      accountType: 'Organization',
      repositorySelection: 'selected',
      permissions: {},
    },
  });
  return { id, installationId: installSeq };
}

function githubRepo(
  id: number,
  extra: Partial<{ full_name: string; private: boolean; default_branch: string }> = {},
) {
  return {
    id,
    full_name: extra.full_name ?? `octo-org/repo-${String(id)}`,
    private: extra.private ?? true,
    default_branch: extra.default_branch ?? 'trunk',
    archived: false,
  };
}

describe('GET /fixtures', () => {
  it('returns exactly name and description for each fixture, for owners and admins', async () => {
    for (const agent of [t.owner.agent, t.admin.agent]) {
      const res = await agent.call('get', r.orgPath('/fixtures'));
      expect(res.status).toBe(200);
      const items = res.body as { name: string; description: string }[];
      expect(items.map((i) => i.name)).toEqual([
        'ambiguous-manifest',
        'compose-basic',
        'cycle-manifest',
        'demo-notes',
        'malicious',
        'node-single',
        'too-many-services',
        'unsupported-python',
      ]);
      for (const item of items) expect(Object.keys(item).sort()).toEqual(['description', 'name']);
      expect(items.find((i) => i.name === 'demo-notes')?.description).toMatch(/demo/i);
    }
  });

  it('is refused for developers and viewers and answers 404 when fixtures are disabled', async () => {
    for (const agent of [t.developer.agent, t.viewer.agent]) {
      expect((await agent.call('get', r.orgPath('/fixtures'))).status).toBe(403);
    }
    expect((await noFixtures.t.owner.agent.call('get', noFixtures.orgPath('/fixtures'))).status).toBe(404);
    expect(
      (await connectFixture('demo-notes', noFixtures.t.owner.agent, noFixtures.orgPath('/repositories')))
        .status,
    ).toBe(404);
  });
});

describe('connecting a fixture', () => {
  it('connects as an honest local fixture that is trusted, with audit and domain event', async () => {
    const res = await connectFixture('demo-notes');
    expect(res.status).toBe(201);
    const repo = res.body as Repo;
    expect(repo).toMatchObject({
      provider: 'local_fixture',
      fullName: 'fixtures/demo-notes',
      defaultBranch: 'main',
      isPrivate: false,
      trustedForBuild: true,
      connectionLabel: FIXTURE_LABEL,
      disconnectedAt: null,
    });
    const row = await h.td.db.repository.findUniqueOrThrow({ where: { id: repo.id } });
    expect(row).toMatchObject({
      providerRepoId: 'fixture:demo-notes',
      githubInstallationId: null,
      connectedByUserId: t.owner.id,
      organizationId: t.org.id,
    });
    const audit = await t.audit('repository.connected');
    expect(audit.at(-1)?.metadata).toMatchObject({
      provider: 'local_fixture',
      fullName: 'fixtures/demo-notes',
      reconnected: false,
    });
    const emitted = (await events('repository.connected')).filter((e) => e.subjectId === repo.id);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.data).toEqual({
      repositoryId: repo.id,
      provider: 'local_fixture',
      fullName: 'fixtures/demo-notes',
    });
  });

  it('does not check fixture size when connecting', async () => {
    expect((await connectFixture('too-many-services')).status).toBe(201);
  });

  it('answers 409 REPO_CONNECTION_EXISTS for a connected fixture, also under concurrent requests', async () => {
    expect((await connectFixture('node-single')).status).toBe(201);
    const dup = await connectFixture('node-single', t.admin.agent);
    expect(dup.status).toBe(409);
    expect((dup.body as { error: { code: string } }).error.code).toBe('REPO_CONNECTION_EXISTS');
    const results = await Promise.all(Array.from({ length: 4 }, () => connectFixture('compose-basic')));
    expect(results.map((x) => x.status).sort()).toEqual([201, 409, 409, 409]);
    expect(
      await h.td.db.repository.count({
        where: { organizationId: t.org.id, providerRepoId: 'fixture:compose-basic' },
      }),
    ).toBe(1);
  });

  it('refuses developers and viewers (403), unknown fixtures (404) and bad bodies (400)', async () => {
    for (const agent of [t.developer.agent, t.viewer.agent]) {
      expect((await connectFixture('cycle-manifest', agent)).status).toBe(403);
    }
    expect((await connectFixture('does-not-exist')).status).toBe(404);
    expect((await connectFixture('Demo-Notes')).status).toBe(400);
    expect((await connectFixture('../etc')).status).toBe(400);
    const extra = await t.owner.agent.call('post', r.orgPath('/repositories'), {
      provider: 'local_fixture',
      fixtureName: 'cycle-manifest',
      fullName: 'evil/name',
    });
    expect(extra.status).toBe(400);
    expect((extra.body as { error: { details: { code: string }[] } }).error.details[0]?.code).toBe(
      'unknown_field',
    );
  });

  it('replays the same response for the same Idempotency-Key', async () => {
    const key = `connect-${newId()}`;
    const send = () =>
      t.owner.agent
        .call('post', r.orgPath('/repositories'), {
          provider: 'local_fixture',
          fixtureName: 'unsupported-python',
        })
        .set('Idempotency-Key', key);
    const first = await send();
    const second = await send();
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect((second.body as Repo).id).toBe((first.body as Repo).id);
    expect(second.headers['idempotent-replayed']).toBe('true');
  });
});

describe('fixture refs', () => {
  it('lists the single main branch with the pseudo SHA, and no pull requests', async () => {
    const repo = await fixtureRepo('ambiguous-manifest');
    const { commitSha } = await createFixtureSource(FIXTURES_DIR, 'ambiguous-manifest').resolve({
      type: 'branch',
      name: 'main',
    });
    const res = await t.viewer.agent.call('get', r.orgPath(`/repositories/${repo.id}/refs?type=branch`));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      items: [{ type: 'branch', name: 'main', commitSha, pullRequestNumber: null, title: null }],
      nextCursor: null,
    });
    const prs = await t.viewer.agent.call(
      'get',
      r.orgPath(`/repositories/${repo.id}/refs?type=pull_request`),
    );
    expect(prs.body).toEqual({ items: [], nextCursor: null });
    expect(
      (await t.viewer.agent.call('get', r.orgPath(`/repositories/${repo.id}/refs?type=tag`))).status,
    ).toBe(400);
    expect((await t.viewer.agent.call('get', r.orgPath(`/repositories/${repo.id}/refs`))).status).toBe(400);
  });
});

describe('connecting a GitHub repository', () => {
  it('takes name, visibility and branch from GitHub through the installation, and starts untrusted', async () => {
    const inst = await linkInstallation();
    fake.state.repositories = [
      githubRepo(7001, { full_name: 'octo-org/hello', private: true, default_branch: 'trunk' }),
    ];
    const res = await t.admin.agent.call('post', r.orgPath('/repositories'), {
      provider: 'github',
      installationRecordId: inst.id,
      providerRepoId: '7001',
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      provider: 'github',
      fullName: 'octo-org/hello',
      defaultBranch: 'trunk',
      isPrivate: true,
      trustedForBuild: false,
      connectionLabel: 'GitHub',
    });
    const row = await h.td.db.repository.findUniqueOrThrow({ where: { id: (res.body as Repo).id } });
    expect(row).toMatchObject({
      githubInstallationId: inst.id,
      providerRepoId: '7001',
      connectedByUserId: t.admin.id,
    });
    expect((await events('repository.connected')).some((e) => e.subjectId === row.id)).toBe(true);
    expect((await t.audit('repository.connected')).at(-1)?.metadata).toMatchObject({
      provider: 'github',
      fullName: 'octo-org/hello',
    });
    // Only the installation's own token was used.
    expect(fake.requests.some((q) => q.path === '/repositories/7001')).toBe(true);
  });

  it('never trusts name, visibility or branch from the request body', async () => {
    const inst = await linkInstallation();
    fake.state.repositories = [githubRepo(7002)];
    const res = await t.owner.agent.call('post', r.orgPath('/repositories'), {
      provider: 'github',
      installationRecordId: inst.id,
      providerRepoId: '7002',
      fullName: 'attacker/repo',
      isPrivate: false,
      defaultBranch: 'evil',
      trustedForBuild: true,
    });
    expect(res.status).toBe(400);
    expect(
      await h.td.db.repository.count({ where: { providerRepoId: '7002', organizationId: t.org.id } }),
    ).toBe(0);
  });

  it('answers 404 for a repository the installation cannot see, and for a bad id', async () => {
    const inst = await linkInstallation();
    fake.state.repositories = [githubRepo(7003)];
    const unseen = await t.owner.agent.call('post', r.orgPath('/repositories'), {
      provider: 'github',
      installationRecordId: inst.id,
      providerRepoId: '9999',
    });
    expect(unseen.status).toBe(404);
    for (const providerRepoId of ['abc', '', '12/../3', '1.5']) {
      const bad = await t.owner.agent.call('post', r.orgPath('/repositories'), {
        provider: 'github',
        installationRecordId: inst.id,
        providerRepoId,
      });
      expect(bad.status).toBe(400);
    }
  });

  it('T-SEC-01: another organization’s installation record, or a deleted one, is 404', async () => {
    const mine = await linkInstallation();
    const foreign = await linkInstallation(t.otherOrg.id);
    fake.state.repositories = [githubRepo(7004)];
    const viaForeign = await t.owner.agent.call('post', r.orgPath('/repositories'), {
      provider: 'github',
      installationRecordId: foreign.id,
      providerRepoId: '7004',
    });
    expect(viaForeign.status).toBe(404);
    await h.td.db.githubInstallation.update({ where: { id: mine.id }, data: { deletedAt: new Date() } });
    const viaDeleted = await t.owner.agent.call('post', r.orgPath('/repositories'), {
      provider: 'github',
      installationRecordId: mine.id,
      providerRepoId: '7004',
    });
    expect(viaDeleted.status).toBe(404);
    const random = await t.owner.agent.call('post', r.orgPath('/repositories'), {
      provider: 'github',
      installationRecordId: newId(),
      providerRepoId: '7004',
    });
    expect(random.status).toBe(404);
    expect(fake.requests.filter((q) => q.path === '/repositories/7004')).toEqual([]);
  });

  it('is refused for developers and viewers, and answers 503 when GitHub is disabled', async () => {
    const inst = await linkInstallation();
    fake.state.repositories = [githubRepo(7005)];
    for (const agent of [t.developer.agent, t.viewer.agent]) {
      const res = await agent.call('post', r.orgPath('/repositories'), {
        provider: 'github',
        installationRecordId: inst.id,
        providerRepoId: '7005',
      });
      expect(res.status).toBe(403);
    }
    const disabled = await noGithub.t.owner.agent.call('post', noGithub.orgPath('/repositories'), {
      provider: 'github',
      installationRecordId: newId(),
      providerRepoId: '7005',
    });
    expect(disabled.status).toBe(503);
    expect((disabled.body as { error: { code: string } }).error.code).toBe('GITHUB_NOT_CONFIGURED');
  });

  it('answers 409 for a repository that is already connected', async () => {
    const inst = await linkInstallation();
    fake.state.repositories = [githubRepo(7006)];
    const body = { provider: 'github', installationRecordId: inst.id, providerRepoId: '7006' };
    expect((await t.owner.agent.call('post', r.orgPath('/repositories'), body)).status).toBe(201);
    const dup = await t.owner.agent.call('post', r.orgPath('/repositories'), body);
    expect(dup.status).toBe(409);
    expect((dup.body as { error: { code: string } }).error.code).toBe('REPO_CONNECTION_EXISTS');
  });

  it('lists GitHub refs with cursors, mapping branches and pull requests', async () => {
    const inst = await linkInstallation();
    fake.state.repositories = [githubRepo(7007, { full_name: 'octo-org/refs' })];
    fake.state.branches = {
      'octo-org/refs': ['main', 'dev', 'feat'].map((name, i) => ({ name, sha: String(i + 1).repeat(40) })),
    };
    fake.state.pulls = {
      'octo-org/refs': [{ number: 12, title: 'Add thing', headSha: 'c'.repeat(40), headRef: 'thing' }],
    };
    const repo = (
      await t.owner.agent.call('post', r.orgPath('/repositories'), {
        provider: 'github',
        installationRecordId: inst.id,
        providerRepoId: '7007',
      })
    ).body as Repo;
    const first = await t.developer.agent.call(
      'get',
      r.orgPath(`/repositories/${repo.id}/refs?type=branch&limit=2`),
    );
    const page = first.body as { items: { name: string; commitSha: string }[]; nextCursor: string | null };
    expect(page.items.map((i) => i.name)).toEqual(['main', 'dev']);
    expect(page.items[0]?.commitSha).toBe('1'.repeat(40));
    const second = await t.developer.agent.call(
      'get',
      r.orgPath(
        `/repositories/${repo.id}/refs?type=branch&limit=2&cursor=${encodeURIComponent(page.nextCursor ?? '')}`,
      ),
    );
    expect((second.body as typeof page).items.map((i) => i.name)).toEqual(['feat']);
    const prs = await t.developer.agent.call(
      'get',
      r.orgPath(`/repositories/${repo.id}/refs?type=pull_request`),
    );
    expect((prs.body as { items: unknown[] }).items).toEqual([
      {
        type: 'pull_request',
        name: '12',
        commitSha: 'c'.repeat(40),
        pullRequestNumber: 12,
        title: 'Add thing',
      },
    ]);
    fake.route('GET', /\/branches$/, { status: 500, json: {} });
    expect(
      (await t.developer.agent.call('get', r.orgPath(`/repositories/${repo.id}/refs?type=branch`))).status,
    ).toBe(502);
  });
});

describe('reading, trusting and listing', () => {
  it('lets every role read, and API keys with the read scope list', async () => {
    const repo = await fixtureRepo('malicious');
    for (const agent of [t.owner.agent, t.admin.agent, t.developer.agent, t.viewer.agent]) {
      const res = await agent.call('get', r.orgPath(`/repositories/${repo.id}`));
      expect(res.status).toBe(200);
      expect((res.body as Repo).id).toBe(repo.id);
    }
    const key = await t.apiKeySecret();
    const list = await request(h.app).get(r.orgPath('/repositories')).set('Authorization', `Bearer ${key}`);
    expect(list.status).toBe(200);
    const connect = await request(h.app)
      .post(r.orgPath('/repositories'))
      .set('Authorization', `Bearer ${key}`)
      .send({ provider: 'local_fixture', fixtureName: 'cycle-manifest' });
    expect(connect.status).toBe(403);
    expect((connect.body as { error: { code: string } }).error.code).toBe('SCOPE_INSUFFICIENT');
  });

  it('lets only the owner set trust, in both directions and on any repository, with an audit row each time it changes', async () => {
    const repo = await fixtureRepo('demo-notes');
    const patch = (agent: Agent, trusted: boolean) =>
      agent.call('patch', r.orgPath(`/repositories/${repo.id}`), { trustedForBuild: trusted });
    for (const agent of [t.admin.agent, t.developer.agent, t.viewer.agent]) {
      expect((await patch(agent, false)).status).toBe(403);
    }
    const before = (await t.audit('repository.trust_changed')).length;
    const off = await patch(t.owner.agent, false);
    expect(off.status).toBe(200);
    expect((off.body as Repo).trustedForBuild).toBe(false);
    expect((await patch(t.owner.agent, false)).status).toBe(200);
    const on = await patch(t.owner.agent, true);
    expect((on.body as Repo).trustedForBuild).toBe(true);
    const audit = await t.audit('repository.trust_changed');
    expect(audit.slice(before).map((a) => a.metadata)).toEqual([
      expect.objectContaining({ trustedForBuild: false, previous: true }),
      expect.objectContaining({ trustedForBuild: true, previous: false }),
    ]);
    const bad = await t.owner.agent.call('patch', r.orgPath(`/repositories/${repo.id}`), {
      trustedForBuild: 'yes',
    });
    expect(bad.status).toBe(400);
    const extra = await t.owner.agent.call('patch', r.orgPath(`/repositories/${repo.id}`), {
      trustedForBuild: true,
      fullName: 'x',
    });
    expect(extra.status).toBe(400);
  });

  it('lists newest first with cursors and hides disconnected repositories unless asked', async () => {
    const org = await h.seedOrg('rp-list', [{ userId: t.owner.id, role: 'owner' }]);
    const path = `/v1/orgs/${org.id}/repositories`;
    const names = ['demo-notes', 'node-single', 'compose-basic'];
    const made: Repo[] = [];
    for (const name of names) made.push((await connectFixture(name, t.owner.agent, path)).body as Repo);
    await t.owner.agent.call('delete', `${path}/${made[1]?.id ?? ''}`);
    const page1 = await t.owner.agent.call('get', `${path}?limit=1`);
    const body1 = page1.body as { items: Repo[]; nextCursor: string | null };
    expect(body1.items.map((i) => i.id)).toEqual([made[2]?.id]);
    const page2 = await t.owner.agent.call(
      'get',
      `${path}?limit=5&cursor=${encodeURIComponent(body1.nextCursor ?? '')}`,
    );
    expect((page2.body as { items: Repo[] }).items.map((i) => i.id)).toEqual([made[0]?.id]);
    const all = await t.owner.agent.call('get', `${path}?includeDisconnected=true`);
    expect((all.body as { items: Repo[] }).items.map((i) => i.id)).toEqual(
      [made[2]?.id, made[1]?.id, made[0]?.id].filter(Boolean),
    );
    expect((await t.owner.agent.call('get', `${path}?cursor=not-a-cursor`)).status).toBe(400);
    expect((await t.owner.agent.call('get', `${path}?includeDisconnected=maybe`)).status).toBe(400);
    expect((await t.owner.agent.call('get', `${path}?limit=0`)).status).toBe(400);
  });
});

describe('disconnecting and reconnecting', () => {
  async function liveEnvironment(repoId: string) {
    const projectId = newId();
    const target = newId();
    const spec = newId();
    await h.td.db.project.create({
      data: {
        id: projectId,
        organizationId: t.org.id,
        repositoryId: repoId,
        name: 'P',
        slug: `p-${projectId.slice(-8)}`,
      },
    });
    await h.td.db.deploymentTarget.create({
      data: {
        id: target,
        organizationId: t.org.id,
        name: `t-${target.slice(-8)}`,
        kind: 'simulated',
        config: {},
      },
    });
    await h.td.db.environmentSpecRecord.create({
      data: { id: spec, organizationId: t.org.id, projectId, name: 'spec' },
    });
    const env = await seedEnvironment(
      h.td.db,
      { organizationId: t.org.id, projectId, targetId: target, specId: spec },
      { refType: 'branch', refName: 'main' },
    );
    return { projectId, envId: env.id };
  }

  it('is blocked while environments exist, then succeeds once, and a second call is a no-op 204', async () => {
    const repo = await fixtureRepo('cycle-manifest');
    const { envId } = await liveEnvironment(repo.id);
    const blocked = await t.admin.agent.call('delete', r.orgPath(`/repositories/${repo.id}`));
    expect(blocked.status).toBe(409);
    expect((blocked.body as { error: { code: string } }).error.code).toBe('CONFLICT');
    expect(
      (await h.td.db.repository.findUniqueOrThrow({ where: { id: repo.id } })).disconnectedAt,
    ).toBeNull();

    await h.td.db.environment.update({ where: { id: envId }, data: { deletedAt: new Date() } });
    const auditBefore = (await t.audit('repository.disconnected')).length;
    const eventsBefore = (await events('repository.disconnected')).length;
    const done = await t.admin.agent.call('delete', r.orgPath(`/repositories/${repo.id}`));
    expect(done.status).toBe(204);
    const again = await t.admin.agent.call('delete', r.orgPath(`/repositories/${repo.id}`));
    expect(again.status).toBe(204);
    expect((await t.audit('repository.disconnected')).length).toBe(auditBefore + 1);
    const emitted = await events('repository.disconnected');
    expect(emitted.length).toBe(eventsBefore + 1);
    expect(emitted.at(-1)?.data).toEqual({ repositoryId: repo.id });

    const got = await t.viewer.agent.call('get', r.orgPath(`/repositories/${repo.id}`));
    expect((got.body as Repo).disconnectedAt).not.toBeNull();
    expect(
      (await t.viewer.agent.call('get', r.orgPath(`/repositories/${repo.id}/refs?type=branch`))).status,
    ).toBe(404);
  });

  it('is refused for developers and viewers, and unknown ids are 404', async () => {
    const repo = await fixtureRepo('demo-notes');
    for (const agent of [t.developer.agent, t.viewer.agent]) {
      expect((await agent.call('delete', r.orgPath(`/repositories/${repo.id}`))).status).toBe(403);
    }
    expect((await t.owner.agent.call('delete', r.orgPath(`/repositories/${newId()}`))).status).toBe(404);
    expect((await t.owner.agent.call('delete', r.orgPath('/repositories/not-a-uuid'))).status).toBe(400);
  });

  it('reconnect revives the same row, keeps its projects, keeps fixtures trusted and resets GitHub repositories to untrusted', async () => {
    const fixture = await fixtureRepo('compose-basic');
    const project = await h.td.db.project.create({
      data: {
        id: newId(),
        organizationId: t.org.id,
        repositoryId: fixture.id,
        name: 'Kept',
        slug: `kept-${newId().slice(-6)}`,
      },
    });
    await t.owner.agent.call('patch', r.orgPath(`/repositories/${fixture.id}`), { trustedForBuild: false });
    expect((await t.owner.agent.call('delete', r.orgPath(`/repositories/${fixture.id}`))).status).toBe(204);
    const back = await connectFixture('compose-basic');
    expect(back.status).toBe(201);
    expect(back.body).toMatchObject({ id: fixture.id, trustedForBuild: true, disconnectedAt: null });
    expect((await h.td.db.project.findUniqueOrThrow({ where: { id: project.id } })).repositoryId).toBe(
      fixture.id,
    );
    expect((await t.audit('repository.connected')).at(-1)?.metadata).toMatchObject({ reconnected: true });
    expect((await connectFixture('compose-basic')).status).toBe(409);

    const inst = await linkInstallation();
    fake.state.repositories = [githubRepo(7101, { full_name: 'octo-org/again', default_branch: 'main' })];
    const body = { provider: 'github', installationRecordId: inst.id, providerRepoId: '7101' };
    const gh = (await t.owner.agent.call('post', r.orgPath('/repositories'), body)).body as Repo;
    await t.owner.agent.call('patch', r.orgPath(`/repositories/${gh.id}`), { trustedForBuild: true });
    await t.owner.agent.call('delete', r.orgPath(`/repositories/${gh.id}`));
    fake.state.repositories = [githubRepo(7101, { full_name: 'octo-org/renamed', default_branch: 'dev' })];
    const again = await t.owner.agent.call('post', r.orgPath('/repositories'), body);
    expect(again.status).toBe(201);
    expect(again.body).toMatchObject({
      id: gh.id,
      trustedForBuild: false,
      fullName: 'octo-org/renamed',
      defaultBranch: 'dev',
      disconnectedAt: null,
    });
  });
});

describe('T-SEC-01: repositories of another organization', () => {
  it('T-SEC-01: ids from another organization are 404 for read, update, delete and refs, and never listed', async () => {
    const repo = await fixtureRepo('node-single', t.owner.agent);
    const foreign = (
      await connectFixture('node-single', t.stranger.agent, `/v1/orgs/${t.otherOrg.id}/repositories`)
    ).body as Repo;
    const mine = (id: string) => `/v1/orgs/${t.otherOrg.id}/repositories/${id}`;
    expect((await t.stranger.agent.call('get', mine(repo.id))).status).toBe(404);
    expect((await t.stranger.agent.call('patch', mine(repo.id), { trustedForBuild: false })).status).toBe(
      404,
    );
    expect((await t.stranger.agent.call('delete', mine(repo.id))).status).toBe(404);
    expect((await t.stranger.agent.call('get', `${mine(repo.id)}/refs?type=branch`)).status).toBe(404);
    const list = await t.stranger.agent.call(
      'get',
      `/v1/orgs/${t.otherOrg.id}/repositories?includeDisconnected=true`,
    );
    const ids = (list.body as { items: Repo[] }).items.map((i) => i.id);
    expect(ids).toContain(foreign.id);
    expect(ids).not.toContain(repo.id);
    // Not a member of the organization at all.
    expect((await t.stranger.agent.call('get', r.orgPath(`/repositories/${repo.id}`))).status).toBe(404);
    expect((await t.stranger.agent.call('get', r.orgPath('/repositories'))).status).toBe(404);
    expect(
      (await h.td.db.repository.findUniqueOrThrow({ where: { id: repo.id } })).disconnectedAt,
    ).toBeNull();
    // The owner of the first organization cannot touch the other one's repository either.
    expect((await t.owner.agent.call('get', r.orgPath(`/repositories/${foreign.id}`))).status).toBe(404);
  });
});

describe('seed --demo agrees with the service', () => {
  it('connecting the seeded fixture through the service is 409, and seeding twice changes nothing', async () => {
    await seedDatabase(h.deps.db, { demo: true });
    const acme = await h.deps.db.global.organizations.findBySlug('acme');
    expect(acme).not.toBeNull();
    const alice = await h.login('alice@acme.test');
    const again = await alice.call('post', `/v1/orgs/${acme?.id ?? ''}/repositories`, {
      provider: 'local_fixture',
      fixtureName: 'demo-notes',
    });
    expect(again.status).toBe(409);
    expect((again.body as { error: { code: string } }).error.code).toBe('REPO_CONNECTION_EXISTS');

    const seeded = await alice.call('get', `/v1/orgs/${acme?.id ?? ''}/repositories`);
    expect((seeded.body as { items: Repo[] }).items[0]).toMatchObject({
      provider: 'local_fixture',
      fullName: 'fixtures/demo-notes',
      defaultBranch: 'main',
      isPrivate: false,
      trustedForBuild: true,
      connectionLabel: FIXTURE_LABEL,
    });
    const counts = async () => [
      await h.td.db.repository.count({ where: { organizationId: acme?.id ?? '' } }),
      await h.td.db.project.count({ where: { organizationId: acme?.id ?? '' } }),
    ];
    expect(await counts()).toEqual([1, 1]);
    const second = await seedDatabase(h.deps.db, { demo: true });
    expect(second.rows.filter((row) => row.status === 'created')).toEqual([]);
    expect(await counts()).toEqual([1, 1]);
  });
});

describe('no credentials in responses, logs or audit', () => {
  it('keeps installation tokens and keys out of everything observable', async () => {
    const inst = await linkInstallation();
    fake.state.repositories = [githubRepo(7201)];
    h.logLines.length = 0;
    const res = await t.owner.agent.call('post', r.orgPath('/repositories'), {
      provider: 'github',
      installationRecordId: inst.id,
      providerRepoId: '7201',
    });
    const refs = await t.owner.agent.call(
      'get',
      r.orgPath(`/repositories/${(res.body as Repo).id}/refs?type=branch`),
    );
    const audit = JSON.stringify(await t.audit('repository.connected'));
    const output = [JSON.stringify(res.body), JSON.stringify(refs.body), audit, ...h.logLines].join('\n');
    expect(output).not.toMatch(/ghs_/);
    expect(output).not.toMatch(/-----BEGIN/);
    expect(output).not.toContain(r.privateKey);
    expect(output).not.toMatch(/eyJ[\w-]{10,}\.[\w-]{10,}\./);
  });
});
