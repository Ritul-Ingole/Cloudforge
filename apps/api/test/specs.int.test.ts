import { ErrorEnvelopeSchema } from '@cloudforge/contracts';
import { newId } from '@cloudforge/core';
import { afterAll, describe, expect, it } from 'vitest';
import type { Response } from 'supertest';
import { setupLifecycle, specYaml } from './helpers/lifecycle.js';

const lc = await setupLifecycle('sp');
const { r, t, project, db } = lc;

afterAll(async () => {
  await r.close();
});

const errorOf = (res: Response) => ErrorEnvelopeSchema.parse(res.body).error;
const specsPath = (projectId = project.id) => r.orgPath(`/projects/${projectId}/specs`);
type SpecBody = {
  spec: { id: string; latestRevision: number; archivedAt: string | null };
  revision: Record<string, unknown>;
};

describe('POST /projects/{projectId}/specs', () => {
  it('creates a spec with revision 1 from YAML and returns digest, source and warnings', async () => {
    const res = await t.developer.agent.call('post', specsPath(), {
      name: 'notes',
      contentYaml: specYaml('notes-sim.yaml'),
    });
    expect(res.status).toBe(201);
    const body = res.body as SpecBody;
    expect(body.spec).toMatchObject({ latestRevision: 1, archivedAt: null });
    expect(body.revision).toMatchObject({ revision: 1, source: 'manual', warnings: [] });
    expect(String(body.revision['specDigest'])).toMatch(/^[0-9a-f]{64}$/);
    expect(body.revision['createdBy']).toMatchObject({ kind: 'user', id: t.developer.id });
  });

  it('reports secret-looking literals as warnings and still creates the spec', async () => {
    const res = await t.developer.agent.call('post', specsPath(), {
      name: 'secrety',
      contentYaml: specYaml('secret-literal.yaml').replace('target: local', 'target: sim'),
    });
    expect(res.status).toBe(201);
    expect((res.body as SpecBody).revision['warnings']).not.toEqual([]);
  });

  it('refuses viewers (403), a duplicate name (409), a bad name (400) and a missing project (404)', async () => {
    const yaml = specYaml('notes-sim.yaml');
    expect((await t.viewer.agent.call('post', specsPath(), { name: 'v', contentYaml: yaml })).status).toBe(
      403,
    );
    await t.developer.agent.call('post', specsPath(), { name: 'dup', contentYaml: yaml });
    expect(
      errorOf(await t.developer.agent.call('post', specsPath(), { name: 'dup', contentYaml: yaml })).code,
    ).toBe('CONFLICT');
    expect(
      (await t.developer.agent.call('post', specsPath(), { name: 'Bad Name', contentYaml: yaml })).status,
    ).toBe(400);
    expect(
      (await t.developer.agent.call('post', specsPath(newId()), { name: 'xx', contentYaml: yaml })).status,
    ).toBe(404);
  });

  it('answers 422 SPEC_INVALID with issue details for invalid YAML and for an unknown target', async () => {
    const bad = await t.developer.agent.call('post', specsPath(), {
      name: 'bad',
      contentYaml: specYaml('invalid-unknown-field.yaml'),
    });
    expect(bad.status).toBe(422);
    expect(errorOf(bad).code).toBe('SPEC_INVALID');
    expect(errorOf(bad).details?.length).toBeGreaterThan(0);
    const noTarget = specYaml('notes-sim.yaml').replace('target: sim', 'target: nowhere');
    const res = await t.developer.agent.call('post', specsPath(), { name: 'lost', contentYaml: noTarget });
    expect(res.status).toBe(422);
    expect(errorOf(res).details?.map((d) => d.code)).toContain('compile.target_not_found');
  });

  it('answers 413 PAYLOAD_TOO_LARGE above 64 KiB and stores nothing', async () => {
    const before = await db.environmentSpecRecord.count({ where: { organizationId: t.org.id } });
    const res = await t.developer.agent.call('post', specsPath(), {
      name: 'huge',
      contentYaml: `# ${'a'.repeat(70_000)}\n`,
    });
    expect(res.status).toBe(413);
    expect(errorOf(res).code).toBe('PAYLOAD_TOO_LARGE');
    expect(await db.environmentSpecRecord.count({ where: { organizationId: t.org.id } })).toBe(before);
  });

  it('drafts a revision from an analysis (source analysis) and refuses an analysis of another project', async () => {
    const snapshotId = newId();
    await db.repositorySnapshot.create({
      data: {
        id: snapshotId,
        organizationId: t.org.id,
        repositoryId: lc.repo.id,
        commitSha: 'c'.repeat(40),
        fileCount: 1,
        totalBytes: 1,
        treeDigest: 'd'.repeat(64),
      },
    });
    const analysisId = newId();
    const result = (await import('node:fs')).readFileSync(
      new URL('../../../fixtures/expected/demo-notes.analysis.json', import.meta.url),
      'utf8',
    );
    await db.analysis.create({
      data: {
        id: analysisId,
        organizationId: t.org.id,
        projectId: project.id,
        snapshotId,
        status: 'succeeded',
        analyzerVersion: '1.0.0',
        result: JSON.parse(result) as object,
      },
    });
    const res = await t.developer.agent.call('post', specsPath(), {
      name: 'drafted',
      fromAnalysisId: analysisId,
    });
    expect(res.status).toBe(201);
    expect((res.body as SpecBody).revision).toMatchObject({ revision: 1, source: 'analysis' });
    const other = (
      await t.developer.agent.call('post', r.orgPath('/projects'), {
        repositoryId: lc.repo.id,
        name: 'Other',
      })
    ).body as { id: string };
    const wrong = await t.developer.agent.call('post', specsPath(other.id), {
      name: 'wrong',
      fromAnalysisId: analysisId,
    });
    expect(wrong.status).toBe(404);
  });
});

describe('revisions, reads, validation and archive', () => {
  it('numbers revisions and refuses a stale baseRevision with VERSION_CONFLICT', async () => {
    const { specId } = await lc.createSpec('notes-sim.yaml', 'revs');
    const path = r.orgPath(`/specs/${specId}/revisions`);
    const yaml = specYaml('notes-sim.yaml');
    const two = await t.developer.agent.call('post', path, { baseRevision: 1, contentYaml: yaml });
    expect(two.status).toBe(201);
    expect(two.body).toMatchObject({ revision: 2, source: 'manual' });
    const stale = await t.developer.agent.call('post', path, { baseRevision: 1, contentYaml: yaml });
    expect(stale.status).toBe(409);
    expect(errorOf(stale).code).toBe('VERSION_CONFLICT');
    expect((await t.developer.agent.call('get', r.orgPath(`/specs/${specId}`))).body).toMatchObject({
      latestRevision: 2,
    });
    const bad = await t.developer.agent.call('post', path, {
      baseRevision: 2,
      contentYaml: specYaml('invalid-unknown-field.yaml'),
    });
    expect(bad.status).toBe(422);
    expect((await t.developer.agent.call('get', r.orgPath(`/specs/${specId}`))).body).toMatchObject({
      latestRevision: 2,
    });
  });

  it('lists revisions newest first with a cursor and reads one revision by number', async () => {
    const { specId } = await lc.createSpec('notes-sim.yaml', 'paged');
    await t.developer.agent.call('post', r.orgPath(`/specs/${specId}/revisions`), {
      baseRevision: 1,
      contentYaml: specYaml('notes-sim.yaml'),
    });
    const first = await t.viewer.agent.call('get', `${r.orgPath(`/specs/${specId}/revisions`)}?limit=1`);
    expect(first.status).toBe(200);
    const page = first.body as { items: { revision: number }[]; nextCursor: string | null };
    expect(page.items.map((i) => i.revision)).toEqual([2]);
    const second = await t.viewer.agent.call(
      'get',
      `${r.orgPath(`/specs/${specId}/revisions`)}?limit=1&cursor=${page.nextCursor ?? ''}`,
    );
    expect((second.body as typeof page).items.map((i) => i.revision)).toEqual([1]);
    expect((await t.viewer.agent.call('get', r.orgPath(`/specs/${specId}/revisions/1`))).status).toBe(200);
    expect((await t.viewer.agent.call('get', r.orgPath(`/specs/${specId}/revisions/9`))).status).toBe(404);
    expect((await t.viewer.agent.call('get', r.orgPath(`/specs/${specId}/revisions/abc`))).status).toBe(400);
  });

  it('lists specs of a project', async () => {
    const res = await t.viewer.agent.call('get', specsPath());
    expect(res.status).toBe(200);
    expect((res.body as { items: unknown[] }).items.length).toBeGreaterThan(0);
  });

  it('validates YAML without storing anything, for viewers too', async () => {
    const before = await db.specRevision.count({ where: { organizationId: t.org.id } });
    const ok = await t.viewer.agent.call('post', r.orgPath('/spec-validations'), {
      contentYaml: specYaml('notes-sim.yaml'),
    });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ valid: true, issues: [] });
    expect((ok.body as { specDigest: string }).specDigest).toMatch(/^[0-9a-f]{64}$/);
    const bad = await t.viewer.agent.call('post', r.orgPath('/spec-validations'), {
      contentYaml: specYaml('invalid-unknown-field.yaml'),
    });
    expect(bad.status).toBe(200);
    expect(bad.body).toMatchObject({ valid: false, specDigest: null, normalized: null });
    expect((bad.body as { issues: unknown[] }).issues.length).toBeGreaterThan(0);
    const huge = await t.viewer.agent.call('post', r.orgPath('/spec-validations'), {
      contentYaml: `# ${'a'.repeat(70_000)}\n`,
    });
    expect(huge.status).toBe(413);
    expect(await db.specRevision.count({ where: { organizationId: t.org.id } })).toBe(before);
  });

  it('archives a spec without environments, refuses one in use, and refuses revisions of an archived spec', async () => {
    const free = await lc.createSpec('notes-sim.yaml', 'to-archive');
    const archived = await t.developer.agent.call('post', r.orgPath(`/specs/${free.specId}/archive`));
    expect(archived.status).toBe(200);
    expect((archived.body as { archivedAt: string | null }).archivedAt).not.toBeNull();
    expect((await t.developer.agent.call('post', r.orgPath(`/specs/${free.specId}/archive`))).status).toBe(
      200,
    );
    const late = await t.developer.agent.call('post', r.orgPath(`/specs/${free.specId}/revisions`), {
      baseRevision: 1,
      contentYaml: specYaml('notes-sim.yaml'),
    });
    expect(late.status).toBe(409);
    const used = await lc.simEnvironment();
    const blocked = await t.developer.agent.call('post', r.orgPath(`/specs/${used.specId}/archive`));
    expect(blocked.status).toBe(409);
    expect((await t.viewer.agent.call('post', r.orgPath(`/specs/${used.specId}/archive`))).status).toBe(403);
  });

  it('T-SEC-01 a spec of another organization is 404', async () => {
    const { specId } = await lc.createSpec('notes-sim.yaml', 'secret-spec');
    const other = `/v1/orgs/${t.otherOrg.id}`;
    expect((await t.stranger.agent.call('get', `${other}/specs/${specId}`)).status).toBe(404);
    expect((await t.stranger.agent.call('get', `${other}/specs/${specId}/revisions`)).status).toBe(404);
    expect(
      (
        await t.stranger.agent.call('post', `${other}/specs/${specId}/revisions`, {
          baseRevision: 1,
          contentYaml: specYaml('notes-sim.yaml'),
        })
      ).status,
    ).toBe(404);
  });
});
