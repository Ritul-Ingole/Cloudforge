import { readFileSync } from 'node:fs';
import path from 'node:path';
import { factories } from '@cloudforge/test-utils';
import { createRepoHarness } from './repos.js';

const SPEC_FIXTURES = path.resolve(import.meta.dirname, '../../../../fixtures/specs');

/** The text of a fixture spec (`fixtures/specs/<file>`). */
export const specYaml = (file: string): string => readFileSync(path.join(SPEC_FIXTURES, file), 'utf8');

type Created = { id: string };

/**
 * An organization with the demo-notes fixture repository, one project, an enabled `sim` target and
 * an `aws-sandbox` target that is not live-enabled. Helpers create specs and environments through
 * the real API.
 */
export async function setupLifecycle(tag: string) {
  const r = await createRepoHarness(tag);
  const { h, t } = r;
  const db = h.td.db;
  const sim = await factories.target(db, { organizationId: t.org.id, name: 'sim' });
  const aws = await factories.target(db, { organizationId: t.org.id, name: 'aws-sandbox', kind: 'aws' });

  const repo = (
    await t.owner.agent.call('post', r.orgPath('/repositories'), {
      provider: 'local_fixture',
      fixtureName: 'demo-notes',
    })
  ).body as Created;
  const project = (
    await t.developer.agent.call('post', r.orgPath('/projects'), { repositoryId: repo.id, name: 'Notes' })
  ).body as Created;

  let counter = 0;
  const next = (prefix: string): string => `${prefix}-${String((counter += 1))}`;

  /** A spec from a fixture file; returns the spec id and its first revision id. */
  async function createSpec(file = 'notes-sim.yaml', name = next('spec')) {
    const res = await t.developer.agent.call('post', r.orgPath(`/projects/${project.id}/specs`), {
      name,
      contentYaml: specYaml(file),
    });
    if (res.status !== 201)
      throw new Error(`createSpec failed: ${String(res.status)} ${JSON.stringify(res.body)}`);
    const body = res.body as { spec: Created; revision: Created };
    return { specId: body.spec.id, revisionId: body.revision.id, name };
  }

  async function createEnvironment(specId: string, name = next('env'), extra: Record<string, unknown> = {}) {
    const res = await t.developer.agent.call('post', r.orgPath('/environments'), {
      projectId: project.id,
      name,
      specId,
      ref: { type: 'branch', name: 'main' },
      ...extra,
    });
    if (res.status !== 201)
      throw new Error(`createEnvironment failed: ${String(res.status)} ${JSON.stringify(res.body)}`);
    return res.body as { id: string; name: string };
  }

  /** A fresh sim spec and environment. */
  async function simEnvironment() {
    const spec = await createSpec();
    const env = await createEnvironment(spec.specId);
    return { ...spec, envId: env.id };
  }

  return { r, h, t, db, sim, aws, repo, project, createSpec, createEnvironment, simEnvironment, next };
}
export type Lifecycle = Awaited<ReturnType<typeof setupLifecycle>>;
