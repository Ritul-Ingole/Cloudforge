import { readFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { newId } from '@cloudforge/core';
import { createGithubClient, resultDigest } from '@cloudforge/repo-intel';
import type { AnalysisResult } from '@cloudforge/contracts';
import { buildTar } from '@cloudforge/test-utils';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createRepoSourceFactory } from '../src/adapters/repo-provider.js';
import { createConsumer } from '../src/consumer/loop.js';
import { createRegistry } from '../src/handlers/registry.js';
import { createRelay } from '../src/relay/relay.js';
import { retryDispatchJob } from '../src/scheduler/jobs/retry-dispatch.js';
import { createRepoHarness } from './api-harness.js';
import { createHarness, until } from './helpers.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');
const FIXTURES = path.join(REPO_ROOT, 'fixtures/repos');
const golden = (name: string): AnalysisResult =>
  JSON.parse(
    readFileSync(path.join(REPO_ROOT, `fixtures/expected/${name}.analysis.json`), 'utf8'),
  ) as AnalysisResult;

// The API runs on its own harness; the worker runs on the same database.
const r = await createRepoHarness('wk-an');
const { t } = r;
const h = await createHarness({}, { td: r.h.td, db: r.h.deps.db });
const workDir = mkdtempSync(path.join(tmpdir(), 'cf-analyze-'));

const github = createGithubClient({
  appId: '123456',
  slug: 'cloudforge-test',
  clientId: 'Iv1.fakeclientid',
  clientSecret: 'fake-client-secret-for-tests',
  privateKeyPem: Buffer.from(r.privateKey, 'base64').toString('utf8'),
  baseUrl: r.fake.url,
  oauthBaseUrl: r.fake.url,
  timeoutMs: 2000,
  clock: r.h.clock,
});
h.deps.sources = createRepoSourceFactory({ db: h.db, fixturesDir: FIXTURES, github, workDir });

const relay = createRelay({
  db: h.db,
  queue: h.queue,
  clock: h.clock,
  logger: h.deps.logger,
  intervalMs: 20,
});
const consumer = createConsumer(h.deps, createRegistry('production'));
relay.start();
consumer.start();

afterAll(async () => {
  await relay.stop();
  await consumer.stop({ graceSeconds: 2 });
  await h.close();
  await r.close();
});
beforeEach(() => {
  r.fake.clearRoutes();
});

type Created = { id: string };
const agent = t.developer.agent;

async function fixtureProject(fixtureName: string): Promise<Created> {
  const repo = (
    await t.owner.agent.call('post', r.orgPath('/repositories'), { provider: 'local_fixture', fixtureName })
  ).body as Created;
  return (await agent.call('post', r.orgPath('/projects'), { repositoryId: repo.id, name: fixtureName }))
    .body as Created;
}

/** Starts an analysis through the API and returns the analysis and operation ids. */
async function analyze(projectId: string): Promise<{ analysisId: string; operationId: string }> {
  const res = await agent.call('post', r.orgPath(`/projects/${projectId}/analyses`), {});
  expect(res.status).toBe(202);
  const body = res.body as { analysis: Created; operation: Created };
  return { analysisId: body.analysis.id, operationId: body.operation.id };
}

const operation = (id: string) => h.td.db.operation.findUniqueOrThrow({ where: { id } });
const analysisRow = (id: string) => h.td.db.analysis.findUniqueOrThrow({ where: { id } });
/** Makes the waiting retry due now (the database clock decides) and requeues it. */
async function dispatchRetry(operationId: string): Promise<void> {
  h.clock.set(new Date()); // the consumer compares next_attempt_at with this clock
  await h.td.db
    .$executeRaw`UPDATE operations SET next_attempt_at = now() - interval '1 second' WHERE id = ${operationId}::uuid`;
  await retryDispatchJob.run({
    deps: h.deps,
    signal: new AbortController().signal,
    now: () => new Date(),
    logger: h.deps.logger,
  });
}
const untilOperation = (id: string, status: string) =>
  until(async () => (await operation(id)).status === status, 10_000);
const completedEvents = (analysisId: string) =>
  h.td.db.domainEvent.findMany({ where: { subjectId: analysisId, type: 'analysis.completed' } });

describe('analyze operation, end to end (API, outbox, memory queue, consumer)', () => {
  it('demo-notes: succeeds with 3 components, stores the CF-032 golden and emits analysis.completed', async () => {
    const project = await fixtureProject('demo-notes');
    const { analysisId, operationId } = await analyze(project.id);
    await untilOperation(operationId, 'succeeded');

    const row = await analysisRow(analysisId);
    expect(row.status).toBe('succeeded');
    expect(row.result).toEqual(golden('demo-notes'));
    expect(row.resultDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(row.resultDigest).toBe(resultDigest(golden('demo-notes')));
    expect((row.result as AnalysisResult).components).toHaveLength(3);
    expect(await operation(operationId)).toMatchObject({
      status: 'succeeded',
      result: { analysisId, status: 'succeeded', componentCount: 3 },
    });

    const events = await completedEvents(analysisId);
    expect(events).toHaveLength(1);
    expect(events[0]?.data).toEqual({
      analysisId,
      projectId: project.id,
      status: 'succeeded',
      componentCount: 3,
      errorCode: null,
    });

    // The pinned snapshot now holds the real values instead of the placeholder.
    const snapshot = await h.td.db.repositorySnapshot.findUniqueOrThrow({ where: { id: row.snapshotId } });
    expect(snapshot.treeDigest).toBe(golden('demo-notes').treeDigest);
    expect(snapshot.fileCount).toBeGreaterThan(0);

    const read = await agent.call('get', r.orgPath(`/analyses/${analysisId}`));
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ status: 'succeeded', result: golden('demo-notes') });
  });

  it('unsupported-python: the analysis is unsupported and the operation still succeeds', async () => {
    const project = await fixtureProject('unsupported-python');
    const { analysisId, operationId } = await analyze(project.id);
    await untilOperation(operationId, 'succeeded');
    expect((await analysisRow(analysisId)).status).toBe('unsupported');
    const events = await completedEvents(analysisId);
    expect(events).toHaveLength(1);
    expect(events[0]?.data).toMatchObject({ status: 'unsupported', componentCount: 0, errorCode: null });
  });

  describe('GitHub source', () => {
    const SHA = 'e'.repeat(40);

    /** A connected GitHub repository in the API's organization, with one branch and a node-single tarball. */
    async function githubProject(fullName: string): Promise<Created> {
      const suffix = newId().slice(-8);
      const installation = await h.td.db.githubInstallation.create({
        data: {
          id: newId(),
          organizationId: t.org.id,
          installationId: BigInt(9_000_000 + Math.floor(Math.random() * 1000)),
          accountLogin: 'octo-org',
          accountType: 'Organization',
          repositorySelection: 'selected',
          permissions: { contents: 'read' },
        },
      });
      const repo = await h.td.db.repository.create({
        data: {
          id: newId(),
          organizationId: t.org.id,
          provider: 'github',
          githubInstallationId: installation.id,
          providerRepoId: String(Math.floor(Math.random() * 1e9)),
          fullName,
          defaultBranch: 'main',
        },
      });
      r.fake.state.branches[fullName] = [{ name: 'main', sha: SHA }];
      const dir = path.join(FIXTURES, 'node-single');
      r.fake.state.tarballs[SHA] = buildTar(
        ['package.json', 'server.js', 'Dockerfile'].map((name) => ({
          name: `octo-${suffix}/${name}`,
          content: readFileSync(path.join(dir, name), 'utf8'),
        })),
        { gzip: true },
      );
      return (
        await agent.call('post', r.orgPath('/projects'), { repositoryId: repo.id, name: `gh-${suffix}` })
      ).body as Created;
    }

    it('a 502 from the fake GitHub server gives retry_wait, then the second attempt succeeds', async () => {
      const project = await githubProject(`octo-org/svc-${newId().slice(-6)}`);
      let hits = 0;
      r.fake.route('GET', /^\/repos\/[^/]+\/[^/]+\/tarball\//, () => {
        hits += 1;
        return { status: 502, json: { message: 'Bad Gateway' } };
      });
      const { analysisId, operationId } = await analyze(project.id);
      await untilOperation(operationId, 'retry_wait');
      expect(hits).toBe(1);
      expect(await operation(operationId)).toMatchObject({
        failureCode: 'SOURCE_FETCH_FAILED',
        attemptCount: 1,
      });
      // Still running while the operation waits for its next attempt.
      expect((await analysisRow(analysisId)).status).toBe('running');
      expect(await completedEvents(analysisId)).toHaveLength(0);

      r.fake.clearRoutes();
      await dispatchRetry(operationId);
      await untilOperation(operationId, 'succeeded');
      expect((await operation(operationId)).attemptCount).toBe(2);
      const row = await analysisRow(analysisId);
      expect(row.status).toBe('succeeded');
      expect((row.result as AnalysisResult).components).toHaveLength(1);
      expect(await completedEvents(analysisId)).toHaveLength(1);
    });

    it('retries exhausted: the analysis fails with SOURCE_FETCH_FAILED and one analysis.completed', async () => {
      const project = await githubProject(`octo-org/svc-${newId().slice(-6)}`);
      r.fake.route('GET', /^\/repos\/[^/]+\/[^/]+\/tarball\//, {
        status: 502,
        json: { message: 'Bad Gateway' },
      });
      const { analysisId, operationId } = await analyze(project.id);
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        await until(async () => {
          const op = await operation(operationId);
          return op.attemptCount === attempt && (op.status === 'retry_wait' || op.status === 'failed');
        }, 10_000);
        if (attempt < 3) await dispatchRetry(operationId);
      }
      await untilOperation(operationId, 'failed');
      expect(await analysisRow(analysisId)).toMatchObject({
        status: 'failed',
        errorCode: 'SOURCE_FETCH_FAILED',
      });
      const events = await completedEvents(analysisId);
      expect(events).toHaveLength(1);
      expect(events[0]?.data).toMatchObject({ status: 'failed', errorCode: 'SOURCE_FETCH_FAILED' });
    });

    it('GitHub disabled on the worker: fails at once with PROVIDER_AUTH_FAILED, no retry', async () => {
      const project = await githubProject(`octo-org/svc-${newId().slice(-6)}`);
      const enabled = h.deps.sources;
      h.deps.sources = createRepoSourceFactory({ db: h.db, fixturesDir: FIXTURES, github: null, workDir });
      try {
        const { analysisId, operationId } = await analyze(project.id);
        await untilOperation(operationId, 'failed');
        expect(await operation(operationId)).toMatchObject({
          failureCode: 'PROVIDER_AUTH_FAILED',
          failureClass: 'non_retryable',
          attemptCount: 1,
        });
        expect(await analysisRow(analysisId)).toMatchObject({
          status: 'failed',
          errorCode: 'PROVIDER_AUTH_FAILED',
        });
      } finally {
        h.deps.sources = enabled;
      }
    });
  });
});
