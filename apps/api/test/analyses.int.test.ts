import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  AnalysisDtoSchema,
  ComponentOverridesDtoSchema,
  CreateAnalysisResponseSchema,
  ErrorEnvelopeSchema,
} from '@cloudforge/contracts';
import type { AnalysisResult } from '@cloudforge/contracts';
import { newId } from '@cloudforge/core';
import { factories } from '@cloudforge/test-utils';
import { afterAll, describe, expect, it } from 'vitest';
import type { Response } from 'supertest';
import { registeredRoutes } from '../src/http/route.js';
import { classifyRequest } from '../src/middleware/rate-limit.js';
import { createRepoProvider } from '../src/adapters/repo-provider.js';
import { setupLifecycle } from './helpers/lifecycle.js';

const lc = await setupLifecycle('an');
const { r, t, project, repo, db } = lc;

afterAll(async () => {
  await r.close();
});

const GOLDEN = JSON.parse(
  readFileSync(
    path.resolve(import.meta.dirname, '../../../fixtures/expected/demo-notes.analysis.json'),
    'utf8',
  ),
) as AnalysisResult;
const PLACEHOLDER = '0'.repeat(64);

const errorOf = (res: Response) => ErrorEnvelopeSchema.parse(res.body).error;
const create = (projectId = project.id, body: unknown = {}) =>
  t.developer.agent.call('post', r.orgPath(`/projects/${projectId}/analyses`), body);

/** A finished analysis of the project with the golden result stored directly. */
async function storedAnalysis(projectId = project.id) {
  const a = await factories.analysis(db, {
    organizationId: t.org.id,
    projectId,
    repositoryId: repo.id,
    status: 'succeeded',
  });
  await db.analysis.update({
    where: { id: a.id },
    data: { result: GOLDEN, resultDigest: 'd'.repeat(64), completedAt: new Date() },
  });
  return a.id;
}

describe('POST /projects/{projectId}/analyses', () => {
  it('queues an analyze operation: 202, Location, queued analysis pinned to a placeholder snapshot, one outbox row', async () => {
    const res = await create();
    expect(res.status).toBe(202);
    const body = CreateAnalysisResponseSchema.parse(res.body);
    expect(body.analysis).toMatchObject({
      projectId: project.id,
      status: 'queued',
      refName: 'main',
      result: null,
      errorCode: null,
      operationId: body.operation.id,
    });
    expect(body.analysis.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(body.operation).toMatchObject({
      type: 'analyze',
      status: 'queued',
      environmentId: null,
      projectId: project.id,
      analysisId: body.analysis.id,
    });
    expect(res.headers['location']).toBe(r.orgPath(`/operations/${body.operation.id}`));

    const row = await db.analysis.findUniqueOrThrow({
      where: { id: body.analysis.id },
      include: { snapshot: true },
    });
    expect(row.snapshot).toMatchObject({
      treeDigest: PLACEHOLDER,
      fileCount: 0,
      totalBytes: 0,
      refType: 'branch',
    });
    expect(
      await db.outboxMessage.count({
        where: { payload: { path: ['operationId'], equals: body.operation.id } },
      }),
    ).toBe(1);
    expect(
      await db.domainEvent.count({ where: { subjectId: body.operation.id, type: 'operation.queued' } }),
    ).toBe(1);
  });

  it('accepts an explicit ref and rejects an unknown field', async () => {
    expect((await create(project.id, { ref: { type: 'branch', name: 'main' } })).status).toBe(202);
    const bad = await create(project.id, { nope: 1 });
    expect(bad.status).toBe(400);
    expect(errorOf(bad).code).toBe('VALIDATION_FAILED');
  });

  it('allows concurrent analyses of one project (no mutex)', async () => {
    const [a, b] = await Promise.all([create(), create()]);
    expect([a.status, b.status]).toEqual([202, 202]);
    expect((a.body as { analysis: { id: string } }).analysis.id).not.toBe(
      (b.body as { analysis: { id: string } }).analysis.id,
    );
  });

  it('repeats the same Idempotency-Key as one analysis', async () => {
    const key = `an-${newId()}`;
    const first = await create().set('Idempotency-Key', key);
    const second = await create().set('Idempotency-Key', key);
    expect([first.status, second.status]).toEqual([202, 202]);
    expect((second.body as { analysis: { id: string } }).analysis.id).toBe(
      (first.body as { analysis: { id: string } }).analysis.id,
    );
  });

  it('refuses viewers (403) and answers 404 for an unknown project', async () => {
    expect(
      (await t.viewer.agent.call('post', r.orgPath(`/projects/${project.id}/analyses`), {})).status,
    ).toBe(403);
    expect((await create(newId())).status).toBe(404);
  });

  it('never overwrites a fetched snapshot with the placeholder', async () => {
    const first = CreateAnalysisResponseSchema.parse((await create()).body).analysis;
    const row = await db.analysis.findUniqueOrThrow({ where: { id: first.id } });
    await db.repositorySnapshot.update({
      where: { id: row.snapshotId },
      data: { treeDigest: 'a'.repeat(64), fileCount: 7, totalBytes: 99 },
    });
    const again = await create();
    const second = await db.analysis.findUniqueOrThrow({
      where: { id: (again.body as { analysis: { id: string } }).analysis.id },
    });
    expect(second.snapshotId).toBe(row.snapshotId);
    expect(await db.repositorySnapshot.findUniqueOrThrow({ where: { id: row.snapshotId } })).toMatchObject({
      treeDigest: 'a'.repeat(64),
      fileCount: 7,
      totalBytes: 99,
    });
  });

  it('a fixture over the limits gives 422 REPO_TOO_LARGE and creates nothing', async () => {
    // No committed fixture is over the limits, so a temporary one (a 6 MB file, limit 5 MiB) is built.
    const dir = mkdtempSync(path.join(tmpdir(), 'cf-big-'));
    mkdirSync(path.join(dir, 'big-one'));
    writeFileSync(path.join(dir, 'big-one', 'blob.bin'), Buffer.alloc(6 * 1024 * 1024, 1));
    const big = createRepoProvider({
      db: r.h.deps.db,
      fixturesDir: dir,
      fixturesEnabled: true,
      github: null,
    });
    const provider = r.h.deps.repoProvider;
    const original = provider.resolveRef.bind(provider);
    provider.resolveRef = (repoRow, ref) =>
      repoRow.providerRepoId === 'fixture:big-one' ? big.resolveRef(repoRow, ref) : original(repoRow, ref);
    try {
      const repoRow = await db.repository.create({
        data: {
          id: newId(),
          organizationId: t.org.id,
          provider: 'local_fixture',
          providerRepoId: 'fixture:big-one',
          fullName: 'fixture/big-one',
          defaultBranch: 'main',
        },
      });
      const bigProject = await db.project.create({
        data: {
          id: newId(),
          organizationId: t.org.id,
          repositoryId: repoRow.id,
          name: 'Big',
          slug: 'big-one',
        },
      });
      const before = await db.analysis.count({ where: { organizationId: t.org.id } });
      const res = await create(bigProject.id);
      expect(res.status).toBe(422);
      expect(errorOf(res).code).toBe('REPO_TOO_LARGE');
      expect(await db.analysis.count({ where: { organizationId: t.org.id } })).toBe(before);
    } finally {
      provider.resolveRef = original;
    }
  });

  it('a GitHub failure while resolving the ref is a synchronous 502 and creates nothing', async () => {
    const installation = await db.githubInstallation.create({
      data: {
        id: newId(),
        organizationId: t.org.id,
        installationId: 9_100_001n,
        accountLogin: 'octo-org',
        accountType: 'Organization',
        repositorySelection: 'selected',
        permissions: { contents: 'read' },
      },
    });
    const ghRepo = await db.repository.create({
      data: {
        id: newId(),
        organizationId: t.org.id,
        provider: 'github',
        githubInstallationId: installation.id,
        providerRepoId: '9100',
        fullName: 'octo-org/down',
        defaultBranch: 'main',
      },
    });
    const gh = await db.project.create({
      data: {
        id: newId(),
        organizationId: t.org.id,
        repositoryId: ghRepo.id,
        name: 'Down',
        slug: 'down-one',
      },
    });
    r.fake.route('GET', /\/branches\//, { status: 502, json: { message: 'Bad Gateway' } });
    try {
      const before = await db.analysis.count({ where: { organizationId: t.org.id } });
      const res = await create(gh.id);
      expect(res.status).toBe(502);
      expect(errorOf(res).code).toBe('GITHUB_UNAVAILABLE');
      expect(await db.analysis.count({ where: { organizationId: t.org.id } })).toBe(before);
    } finally {
      r.fake.clearRoutes();
    }
  });
});

describe('GET analyses', () => {
  it('lists newest first with a cursor and returns the DTO', async () => {
    const other = await db.project.create({
      data: {
        id: newId(),
        organizationId: t.org.id,
        repositoryId: repo.id,
        name: 'Lists',
        slug: 'lists-one',
      },
    });
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      ids.push(CreateAnalysisResponseSchema.parse((await create(other.id)).body).analysis.id);
    }
    const first = await t.viewer.agent.call('get', r.orgPath(`/projects/${other.id}/analyses?limit=2`));
    expect(first.status).toBe(200);
    const page1 = first.body as { items: { id: string }[]; nextCursor: string | null };
    expect(page1.items.map((i) => i.id)).toEqual([ids[2], ids[1]]);
    const second = await t.viewer.agent.call(
      'get',
      r.orgPath(`/projects/${other.id}/analyses?limit=2&cursor=${String(page1.nextCursor)}`),
    );
    expect((second.body as { items: { id: string }[] }).items.map((i) => i.id)).toEqual([ids[0]]);
    for (const item of page1.items) AnalysisDtoSchema.parse(item);
  });

  it('T-SEC-01 an analysis of organization A is 404 for a user of organization B', async () => {
    const id = await storedAnalysis();
    expect((await t.developer.agent.call('get', r.orgPath(`/analyses/${id}`))).status).toBe(200);
    const foreign = await t.stranger.agent.call('get', `/v1/orgs/${t.otherOrg.id}/analyses/${id}`);
    expect(foreign.status).toBe(404);
    expect(errorOf(foreign).code).toBe('NOT_FOUND');
    // Not a member of organization A at all: the organization itself is hidden.
    const outside = await t.stranger.agent.call('get', r.orgPath(`/analyses/${id}`));
    expect(outside.status).toBe(404);
    expect(
      (await t.stranger.agent.call('get', `/v1/orgs/${t.otherOrg.id}/projects/${project.id}/analyses`))
        .status,
    ).toBe(404);
  });
});

describe('component overrides', () => {
  const path = (projectId: string) => r.orgPath(`/projects/${projectId}/component-overrides`);
  const doc = (components: Record<string, unknown>) => ({
    overrides: { components, edges: { add: [], remove: [] } },
  });

  async function freshProject() {
    return db.project.create({
      data: {
        id: newId(),
        organizationId: t.org.id,
        repositoryId: repo.id,
        name: 'Ov',
        slug: `ov-${newId().slice(-8)}`,
      },
    });
  }

  it('GET without overrides: version 0, ETag "0", empty document', async () => {
    const p = await freshProject();
    const res = await t.viewer.agent.call('get', path(p.id));
    expect(res.status).toBe(200);
    expect(res.headers['etag']).toBe('"0"');
    expect(ComponentOverridesDtoSchema.parse(res.body)).toEqual({
      version: 0,
      overrides: { components: {}, edges: { add: [], remove: [] } },
      updatedAt: null,
    });
  });

  it('follows the ETag flow: If-Match "0" creates, a stale one gives 409, a missing one gives 400', async () => {
    const p = await freshProject();
    const missing = await t.developer.agent.call('put', path(p.id), doc({}));
    expect(missing.status).toBe(400);
    expect(errorOf(missing).code).toBe('VALIDATION_FAILED');

    const first = await t.developer.agent
      .call('put', path(p.id), doc({ web: { exclude: true } }))
      .set('If-Match', '"0"');
    expect(first.status).toBe(200);
    expect(first.headers['etag']).toBe('"1"');
    expect(ComponentOverridesDtoSchema.parse(first.body).version).toBe(1);

    const stale = await t.developer.agent.call('put', path(p.id), doc({})).set('If-Match', '"0"');
    expect(stale.status).toBe(409);
    expect(errorOf(stale).code).toBe('VERSION_CONFLICT');

    const second = await t.developer.agent
      .call('put', path(p.id), doc({ api: { port: 9000 } }))
      .set('If-Match', '"1"');
    expect(second.headers['etag']).toBe('"2"');
    const read = await t.viewer.agent.call('get', path(p.id));
    expect(read.headers['etag']).toBe('"2"');
    expect((read.body as { overrides: { components: object } }).overrides.components).toEqual({
      api: { port: 9000 },
    });
  });

  it('refuses viewers on PUT (403) and answers 404 for an unknown project', async () => {
    const p = await freshProject();
    expect((await t.viewer.agent.call('put', path(p.id), doc({})).set('If-Match', '"0"')).status).toBe(403);
    expect((await t.viewer.agent.call('get', path(newId()))).status).toBe(404);
  });

  it('GET analysis returns the effective result: an exclusion is visible, the stored result is untouched', async () => {
    const p = await freshProject();
    const a = await factories.analysis(db, {
      organizationId: t.org.id,
      projectId: p.id,
      repositoryId: repo.id,
      status: 'succeeded',
    });
    await db.analysis.update({ where: { id: a.id }, data: { result: GOLDEN, resultDigest: 'd'.repeat(64) } });

    const before = AnalysisDtoSchema.parse(
      (await t.viewer.agent.call('get', r.orgPath(`/analyses/${a.id}`))).body,
    );
    expect(before.result?.components.map((c) => c.name)).toEqual(['api', 'db', 'web']);

    await t.developer.agent
      .call('put', path(p.id), doc({ web: { exclude: true }, ghost: { exclude: true } }))
      .set('If-Match', '"0"');
    const after = AnalysisDtoSchema.parse(
      (await t.viewer.agent.call('get', r.orgPath(`/analyses/${a.id}`))).body,
    );
    expect(after.result?.components.map((c) => c.name)).toEqual(['api', 'db']);
    // Overrides for an unknown component are stored; the warning is in the effective result.
    expect(after.result?.findings.some((f) => f.code === 'override.unknown_component')).toBe(true);
    expect((await db.analysis.findUniqueOrThrow({ where: { id: a.id } })).result).toEqual(GOLDEN);
  });
});

describe('cancelling a queued analyze operation', () => {
  it('fails the analysis with CANCELLED and emits exactly one analysis.completed', async () => {
    const created = CreateAnalysisResponseSchema.parse((await create()).body);
    const res = await t.developer.agent.call('post', r.orgPath(`/operations/${created.operation.id}/cancel`));
    expect(res.status).toBe(200);
    expect(await db.analysis.findUniqueOrThrow({ where: { id: created.analysis.id } })).toMatchObject({
      status: 'failed',
      errorCode: 'CANCELLED',
    });
    const events = await db.domainEvent.findMany({
      where: { subjectId: created.analysis.id, type: 'analysis.completed' },
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.data).toMatchObject({ status: 'failed', componentCount: 0, errorCode: 'CANCELLED' });
  });
});

describe('rate-limit classes', () => {
  it('puts the five analysis routes in the session or key class', () => {
    const mine = registeredRoutes().filter((route) =>
      /\/(analyses|component-overrides)(\/|$)/.test(route.path),
    );
    expect(mine).toHaveLength(5);
    for (const route of mine) {
      expect(classifyRequest(route.method, route.path, 'user'), `${route.method} ${route.path}`).toBe(
        'session',
      );
      expect(classifyRequest(route.method, route.path, 'api_key'), `${route.method} ${route.path}`).toBe(
        'key',
      );
    }
  });
});
