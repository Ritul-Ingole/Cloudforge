import { newId } from '@cloudforge/core';
import { seedEnvironment } from '@cloudforge/test-utils';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createRepoHarness } from './helpers/repos.js';
import type { Agent } from './helpers/harness.js';

const r = await createRepoHarness('pj');
const { h, t } = r;

afterAll(async () => {
  await r.close();
});

type Project = {
  id: string;
  repositoryId: string;
  name: string;
  slug: string;
  rootPath: string;
  createdAt: string;
  archivedAt: string | null;
  latestAnalysis: unknown;
};
type Repo = { id: string };

const repo = (
  await t.owner.agent.call('post', r.orgPath('/repositories'), {
    provider: 'local_fixture',
    fixtureName: 'demo-notes',
  })
).body as Repo;
const foreignRepo = (
  await t.stranger.agent.call('post', `/v1/orgs/${t.otherOrg.id}/repositories`, {
    provider: 'local_fixture',
    fixtureName: 'demo-notes',
  })
).body as Repo;

const create = (
  body: Record<string, unknown>,
  agent: Agent = t.developer.agent,
  path = r.orgPath('/projects'),
) => agent.call('post', path, { repositoryId: repo.id, ...body });

describe('POST /projects', () => {
  it('lets owners, admins and developers create, and returns the DTO with defaults', async () => {
    const res = await create({ name: 'Notes API' }, t.developer.agent);
    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      id: (res.body as Project).id,
      repositoryId: repo.id,
      name: 'Notes API',
      slug: 'notes-api',
      rootPath: '.',
      createdAt: (res.body as Project).createdAt,
      archivedAt: null,
      latestAnalysis: null,
    });
    expect((await create({ name: 'Admin One' }, t.admin.agent)).status).toBe(201);
    expect((await create({ name: 'Owner One' }, t.owner.agent)).status).toBe(201);
    const row = await h.td.db.project.findUniqueOrThrow({ where: { id: (res.body as Project).id } });
    expect(row).toMatchObject({ organizationId: t.org.id, createdByUserId: t.developer.id });
  });

  it('refuses viewers, and an API key without the environments:write scope', async () => {
    expect((await create({ name: 'Viewer Try' }, t.viewer.agent)).status).toBe(403);
    const readKey = await t.owner.agent.call('post', r.orgPath('/api-keys'), {
      name: 'ro',
      scopes: ['read'],
    });
    const secret = (readKey.body as { secret: string }).secret;
    const denied = await request(h.app)
      .post(r.orgPath('/projects'))
      .set('Authorization', `Bearer ${secret}`)
      .send({ repositoryId: repo.id, name: 'Key Try' });
    expect(denied.status).toBe(403);
    const key = await t.apiKeySecret();
    const ok = await request(h.app)
      .post(r.orgPath('/projects'))
      .set('Authorization', `Bearer ${key}`)
      .send({ repositoryId: repo.id, name: 'Key Project' });
    expect(ok.status).toBe(201);
  });

  it.each([
    ['Notes App!', 'notes-app'],
    ['  My   Cool__API  ', 'my-cool-api'],
    ['123 Numbers First', 'numbers-first'],
    ['UPPER lower', 'upper-lower'],
    ['Trailing dash -', 'trailing-dash'],
    ['x'.repeat(60), 'x'.repeat(40)],
  ])('derives the slug from the name %j as %j', async (name, slug) => {
    const res = await create({ name });
    expect(res.status).toBe(201);
    expect((res.body as Project).slug).toBe(slug);
  });

  it.each(['123', '!!!', 'a', '---', 'ab'])(
    'answers 400 VALIDATION_FAILED when the name %j gives no valid slug',
    async (name) => {
      const res = await create({ name });
      expect(res.status).toBe(400);
      expect((res.body as { error: { code: string; details: { path: string }[] } }).error).toMatchObject({
        code: 'VALIDATION_FAILED',
      });
    },
  );

  it('uses an explicit valid slug and rejects invalid ones', async () => {
    const ok = await create({ name: 'Explicit', slug: 'my-slug-1' });
    expect((ok.body as Project).slug).toBe('my-slug-1');
    for (const slug of ['Bad_Slug', '1abc', 'a', 'ab-', 'x'.repeat(41), 'has space', '']) {
      const res = await create({ name: 'Bad Slug', slug });
      expect(res.status).toBe(400);
    }
  });

  it('answers 409 CONFLICT for a duplicate slug, also under concurrent requests', async () => {
    expect((await create({ name: 'Dup One', slug: 'dup-slug' })).status).toBe(201);
    const dup = await create({ name: 'Dup Two', slug: 'dup-slug' });
    expect(dup.status).toBe(409);
    expect((dup.body as { error: { code: string } }).error.code).toBe('CONFLICT');
    const results = await Promise.all(
      Array.from({ length: 4 }, (_, i) => create({ name: `Race ${String(i)}`, slug: 'race-slug' })),
    );
    expect(results.map((x) => x.status).sort()).toEqual([201, 409, 409, 409]);
  });

  it.each([
    ['apps/web/', 'apps/web'],
    ['./apps//web', 'apps/web'],
    ['.', '.'],
    ['a/./b', 'a/b'],
  ])('normalizes rootPath %j to %j', async (rootPath, expected) => {
    const res = await create({ name: `Root ${rootPath}`, slug: `root-${newId().slice(-8)}`, rootPath });
    expect(res.status).toBe(201);
    expect((res.body as Project).rootPath).toBe(expected);
  });

  it.each(['..', '../x', 'a/../../x', '/abs', 'a\\b', 'x'.repeat(256)])(
    'answers 400 for rootPath %j',
    async (rootPath) => {
      const res = await create({ name: 'Bad Root', slug: `bad-${newId().slice(-8)}`, rootPath });
      expect(res.status).toBe(400);
      const details = (res.body as { error: { details: { path: string }[] } }).error.details;
      expect(details.some((d) => d.path === '/rootPath')).toBe(true);
    },
  );

  it('answers 400 for unknown fields and bad names, and 404 for unknown or disconnected repositories', async () => {
    expect((await create({ name: 'Extra', archivedAt: null })).status).toBe(400);
    expect((await create({ name: '' })).status).toBe(400);
    expect((await create({ name: 'n'.repeat(61) })).status).toBe(400);
    expect((await create({ name: 'No Repo', repositoryId: newId() })).status).toBe(404);
    expect((await create({ name: 'Bad Id', repositoryId: 'nope' })).status).toBe(400);
    const gone = (
      await t.owner.agent.call('post', r.orgPath('/repositories'), {
        provider: 'local_fixture',
        fixtureName: 'cycle-manifest',
      })
    ).body as Repo;
    await t.owner.agent.call('delete', r.orgPath(`/repositories/${gone.id}`));
    expect((await create({ name: 'Gone Repo', repositoryId: gone.id })).status).toBe(404);
  });

  it('replays the same project for the same Idempotency-Key', async () => {
    const key = `project-${newId()}`;
    const send = () =>
      t.developer.agent
        .call('post', r.orgPath('/projects'), { repositoryId: repo.id, name: 'Idem Project' })
        .set('Idempotency-Key', key);
    const first = await send();
    const second = await send();
    expect(first.status).toBe(201);
    expect((second.body as Project).id).toBe((first.body as Project).id);
    expect(second.headers['idempotent-replayed']).toBe('true');
  });
});

describe('listing, reading and renaming', () => {
  it('lists by name with cursors, filters by repository, and hides archived projects', async () => {
    const org = await h.seedOrg('pj-list', [{ userId: t.owner.id, role: 'owner' }]);
    const base = `/v1/orgs/${org.id}`;
    const lrepo = (
      await t.owner.agent.call('post', `${base}/repositories`, {
        provider: 'local_fixture',
        fixtureName: 'demo-notes',
      })
    ).body as Repo;
    const lrepo2 = (
      await t.owner.agent.call('post', `${base}/repositories`, {
        provider: 'local_fixture',
        fixtureName: 'node-single',
      })
    ).body as Repo;
    const names = ['Delta', 'Alpha', 'Charlie', 'Bravo'];
    const made: Project[] = [];
    for (const name of names)
      made.push(
        (await t.owner.agent.call('post', `${base}/projects`, { repositoryId: lrepo.id, name }))
          .body as Project,
      );
    const other = (
      await t.owner.agent.call('post', `${base}/projects`, { repositoryId: lrepo2.id, name: 'Echo' })
    ).body as Project;
    await t.owner.agent.call('post', `${base}/projects/${made[0]?.id ?? ''}/archive`);

    const page1 = await t.owner.agent.call('get', `${base}/projects?limit=2`);
    const b1 = page1.body as { items: Project[]; nextCursor: string | null };
    expect(b1.items.map((p) => p.name)).toEqual(['Alpha', 'Bravo']);
    const page2 = await t.owner.agent.call(
      'get',
      `${base}/projects?limit=2&cursor=${encodeURIComponent(b1.nextCursor ?? '')}`,
    );
    const b2 = page2.body as typeof b1;
    expect(b2.items.map((p) => p.name)).toEqual(['Charlie', 'Echo']);
    expect(b2.nextCursor).toBeNull();

    const withArchived = await t.owner.agent.call('get', `${base}/projects?includeArchived=true&limit=10`);
    expect((withArchived.body as typeof b1).items.map((p) => p.name)).toEqual([
      'Alpha',
      'Bravo',
      'Charlie',
      'Delta',
      'Echo',
    ]);
    const filtered = await t.owner.agent.call('get', `${base}/projects?repositoryId=${lrepo2.id}`);
    expect((filtered.body as typeof b1).items.map((p) => p.id)).toEqual([other.id]);

    const newest = await t.owner.agent.call('get', `${base}/projects?sort=-createdAt&limit=1`);
    expect((newest.body as typeof b1).items[0]?.id).toBe(other.id);
    const next = await t.owner.agent.call(
      'get',
      `${base}/projects?sort=-createdAt&limit=1&cursor=${encodeURIComponent((newest.body as typeof b1).nextCursor ?? '')}`,
    );
    expect((next.body as typeof b1).items[0]?.name).toBe('Bravo');

    for (const bad of [
      'sort=createdAt',
      'cursor=not-a-cursor',
      'limit=101',
      'includeArchived=1',
      'repositoryId=nope',
    ]) {
      expect((await t.owner.agent.call('get', `${base}/projects?${bad}`)).status).toBe(400);
    }
    // A name cursor is not valid for the date sort.
    const mixed = await t.owner.agent.call(
      'get',
      `${base}/projects?sort=-createdAt&cursor=${encodeURIComponent(b1.nextCursor ?? '')}`,
    );
    expect(mixed.status).toBe(400);
  });

  it('lets viewers and read-scoped API keys read, and answers 404 for unknown ids', async () => {
    const made = (await create({ name: 'Readable' })).body as Project;
    const got = await t.viewer.agent.call('get', r.orgPath(`/projects/${made.id}`));
    expect(got.status).toBe(200);
    expect((got.body as Project).slug).toBe('readable');
    const secret = (
      (await t.owner.agent.call('post', r.orgPath('/api-keys'), { name: 'ro2', scopes: ['read'] })).body as {
        secret: string;
      }
    ).secret;
    const list = await request(h.app).get(r.orgPath('/projects')).set('Authorization', `Bearer ${secret}`);
    expect(list.status).toBe(200);
    expect((await t.viewer.agent.call('get', r.orgPath(`/projects/${newId()}`))).status).toBe(404);
    expect((await t.viewer.agent.call('get', r.orgPath('/projects/not-a-uuid'))).status).toBe(400);
  });

  it('renames with PATCH for writers only, and rejects other fields', async () => {
    const made = (await create({ name: 'Before' })).body as Project;
    const path = r.orgPath(`/projects/${made.id}`);
    const ok = await t.developer.agent.call('patch', path, { name: 'After' });
    expect(ok.status).toBe(200);
    expect((ok.body as Project).name).toBe('After');
    expect((ok.body as Project).slug).toBe('before');
    expect((await t.viewer.agent.call('patch', path, { name: 'Nope' })).status).toBe(403);
    expect((await t.developer.agent.call('patch', path, { name: '' })).status).toBe(400);
    expect((await t.developer.agent.call('patch', path, { name: 'x', slug: 'y' })).status).toBe(400);
    expect(
      (await t.developer.agent.call('patch', r.orgPath(`/projects/${newId()}`), { name: 'x' })).status,
    ).toBe(404);
  });
});

describe('archiving', () => {
  async function withEnvironment(projectId: string) {
    const target = newId();
    const spec = newId();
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
    return seedEnvironment(
      h.td.db,
      { organizationId: t.org.id, projectId, targetId: target, specId: spec },
      { refType: 'branch', refName: 'main' },
    );
  }

  it('archives once; a second archive is a 200 no-op that keeps the first timestamp', async () => {
    const made = (await create({ name: 'To Archive' })).body as Project;
    const first = await t.developer.agent.call('post', r.orgPath(`/projects/${made.id}/archive`));
    expect(first.status).toBe(200);
    const archivedAt = (first.body as Project).archivedAt;
    expect(archivedAt).not.toBeNull();
    h.clock.advance(60_000);
    const second = await t.developer.agent.call('post', r.orgPath(`/projects/${made.id}/archive`));
    expect(second.status).toBe(200);
    expect((second.body as Project).archivedAt).toBe(archivedAt);
    const list = await t.viewer.agent.call('get', r.orgPath('/projects?limit=100'));
    expect((list.body as { items: Project[] }).items.some((p) => p.id === made.id)).toBe(false);
    expect((await t.viewer.agent.call('get', r.orgPath(`/projects/${made.id}`))).status).toBe(200);
  });

  it('is blocked with 409 CONFLICT while environments exist, and allowed once they are deleted', async () => {
    const made = (await create({ name: 'Busy Project' })).body as Project;
    const env = await withEnvironment(made.id);
    const blocked = await t.owner.agent.call('post', r.orgPath(`/projects/${made.id}/archive`));
    expect(blocked.status).toBe(409);
    expect((blocked.body as { error: { code: string } }).error.code).toBe('CONFLICT');
    expect((await h.td.db.project.findUniqueOrThrow({ where: { id: made.id } })).archivedAt).toBeNull();
    await h.td.db.environment.update({ where: { id: env.id }, data: { deletedAt: new Date() } });
    expect((await t.owner.agent.call('post', r.orgPath(`/projects/${made.id}/archive`))).status).toBe(200);
  });

  it('is refused for viewers and unknown ids', async () => {
    const made = (await create({ name: 'Viewer Archive' })).body as Project;
    expect((await t.viewer.agent.call('post', r.orgPath(`/projects/${made.id}/archive`))).status).toBe(403);
    expect((await t.owner.agent.call('post', r.orgPath(`/projects/${newId()}/archive`))).status).toBe(404);
  });
});

describe('T-SEC-01: projects of another organization', () => {
  it('T-SEC-01: repository ids, project ids and list filters from another organization are 404', async () => {
    const mine = (await create({ name: 'Mine Only' })).body as Project;
    const foreign = (
      await t.stranger.agent.call('post', `/v1/orgs/${t.otherOrg.id}/projects`, {
        repositoryId: foreignRepo.id,
        name: 'Theirs',
      })
    ).body as Project;
    expect(foreign.id).toBeTruthy();

    // A repository id from another organization in the body, or as a list filter.
    expect((await create({ name: 'Cross Repo', repositoryId: foreignRepo.id })).status).toBe(404);
    expect(
      (await t.owner.agent.call('get', r.orgPath(`/projects?repositoryId=${foreignRepo.id}`))).status,
    ).toBe(404);
    expect(await h.td.db.project.count({ where: { organizationId: t.org.id, name: 'Cross Repo' } })).toBe(0);

    // Project ids from another organization, in every direction.
    const theirs = (id: string) => r.orgPath(`/projects/${id}`);
    expect((await t.owner.agent.call('get', theirs(foreign.id))).status).toBe(404);
    expect((await t.owner.agent.call('patch', theirs(foreign.id), { name: 'Hijack' })).status).toBe(404);
    expect((await t.owner.agent.call('post', `${theirs(foreign.id)}/archive`)).status).toBe(404);
    expect((await h.td.db.project.findUniqueOrThrow({ where: { id: foreign.id } })).name).toBe('Theirs');
    const own = `/v1/orgs/${t.otherOrg.id}/projects`;
    expect((await t.stranger.agent.call('get', `${own}/${mine.id}`)).status).toBe(404);
    const theirList = await t.stranger.agent.call('get', `${own}?limit=100`);
    expect((theirList.body as { items: Project[] }).items.map((p) => p.id)).toEqual([foreign.id]);

    // Not a member of the first organization at all.
    expect((await t.stranger.agent.call('get', r.orgPath('/projects'))).status).toBe(404);
    expect(
      (
        await t.stranger.agent.call('post', r.orgPath('/projects'), {
          repositoryId: repo.id,
          name: 'Outsider',
        })
      ).status,
    ).toBe(404);
  });
});
