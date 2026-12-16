import { AppError } from '@cloudforge/core';
import { appendAudit, recordDomainEvent } from '@cloudforge/db';
import type { RepositoryRow } from '@cloudforge/db';
import type { ServiceDeps } from '../deps.js';
import { assertCan } from '../domain/authz.js';
import type { AuthzSubject } from '../domain/authz.js';
import type { Page, RefInfo, RepoProviderPort } from '../ports/repo-provider.js';
import { actorOf, auditActor } from './audit-actor.js';

type Opts = { requestId?: string | null };

export type RepositoryService = {
  /** Fixture names the provider can serve. 404 when fixtures are disabled. */
  listFixtures(subject: AuthzSubject): Promise<{ name: string; tooLarge: boolean }[]>;
  /** Fixtures are trusted for build. Size is not checked here (the analysis pre-check is later). */
  connectFixture(
    orgId: string,
    subject: AuthzSubject,
    fixtureName: string,
    opts?: Opts,
  ): Promise<RepositoryRow>;
  /** Name, visibility and branch come from GitHub through the installation, never from the caller. */
  connectGithub(
    orgId: string,
    subject: AuthzSubject,
    input: { installationRecordId: string; providerRepoId: string },
    opts?: Opts,
  ): Promise<RepositoryRow>;
  setTrusted(
    orgId: string,
    subject: AuthzSubject,
    repoId: string,
    trusted: boolean,
    opts?: Opts,
  ): Promise<RepositoryRow>;
  /** Blocked while non-deleted environments exist; a repeated call changes nothing. */
  disconnect(orgId: string, subject: AuthzSubject, repoId: string, opts?: Opts): Promise<void>;
  get(orgId: string, subject: AuthzSubject, repoId: string): Promise<RepositoryRow>;
  listPage(
    orgId: string,
    subject: AuthzSubject,
    filter: { includeDisconnected: boolean },
    after: { createdAt: Date; id: string } | null,
    take: number,
  ): Promise<RepositoryRow[]>;
  listRefs(
    orgId: string,
    subject: AuthzSubject,
    repoId: string,
    type: 'branch' | 'pull_request',
    page: Page,
  ): Promise<{ items: RefInfo[]; nextCursor: string | null }>;
};

const FIXTURE_NAME = /^[a-z0-9-]{1,64}$/;

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002';
}

const exists = (): AppError =>
  new AppError('REPO_CONNECTION_EXISTS', 'This repository is already connected.');
const notFound = (): AppError => new AppError('NOT_FOUND', 'Repository not found.');

/**
 * Repository use cases. Connecting writes the repository, its audit row and the domain event in one
 * transaction. A disconnected repository that is connected again keeps its row (and its projects).
 *
 * @see docs/specs/API.md#7-repositories-projects-analyses-and-specs
 */
export function createRepositoryService(
  deps: ServiceDeps & { provider: RepoProviderPort; fixturesEnabled: boolean },
): RepositoryService {
  const { db, clock, provider } = deps;

  function userId(subject: AuthzSubject): string | null {
    const actor = actorOf(subject.principal);
    if (actor === null) throw new AppError('UNAUTHENTICATED', 'Authentication is required.');
    return actor.kind === 'user' ? actor.userId : null;
  }

  async function connect(
    orgId: string,
    subject: AuthzSubject,
    spec: {
      provider: RepositoryRow['provider'];
      providerRepoId: string;
      githubInstallationId: string | null;
      fullName: string;
      defaultBranch: string;
      isPrivate: boolean;
      trustedForBuild: boolean;
    },
    opts: Opts | undefined,
  ): Promise<RepositoryRow> {
    const actor = actorOf(subject.principal);
    if (actor === null) throw new AppError('UNAUTHENTICATED', 'Authentication is required.');
    const fields = {
      githubInstallationId: spec.githubInstallationId,
      fullName: spec.fullName,
      defaultBranch: spec.defaultBranch,
      isPrivate: spec.isPrivate,
      trustedForBuild: spec.trustedForBuild,
      connectedByUserId: actor.kind === 'user' ? actor.userId : null,
    };
    try {
      return await db.withTransaction(async (tx) => {
        const scoped = tx.forOrg(orgId);
        const existing = await scoped.repositories.findByProviderRepoId(spec.provider, spec.providerRepoId);
        let row: RepositoryRow | null;
        if (existing === null) {
          row = await scoped.repositories.create({
            ...fields,
            provider: spec.provider,
            providerRepoId: spec.providerRepoId,
          });
        } else if (existing.disconnectedAt === null) {
          throw exists();
        } else {
          row = await scoped.repositories.revive(existing.id, fields);
          if (row === null) throw exists();
        }
        await appendAudit(tx, {
          organizationId: orgId,
          actor: auditActor(actor),
          action: 'repository.connected',
          target: { kind: 'repository', id: row.id },
          outcome: 'success',
          requestId: opts?.requestId ?? null,
          metadata: { provider: row.provider, fullName: row.fullName, reconnected: existing !== null },
        });
        await recordDomainEvent(tx, {
          organizationId: orgId,
          type: 'repository.connected',
          subject: { kind: 'repository', id: row.id },
          data: { repositoryId: row.id, provider: row.provider, fullName: row.fullName },
        });
        return row;
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw exists();
      throw err;
    }
  }

  async function load(orgId: string, repoId: string): Promise<RepositoryRow> {
    const row = await db.forOrg(orgId).repositories.get(repoId);
    if (row === null) throw notFound();
    return row;
  }

  return {
    async listFixtures(subject) {
      assertCan(subject, 'repositories.connect');
      if (!deps.fixturesEnabled) throw new AppError('NOT_FOUND', 'Fixtures are not enabled.');
      return provider.listFixtures();
    },

    async connectFixture(orgId, subject, fixtureName, opts) {
      assertCan(subject, 'repositories.connect');
      userId(subject);
      if (!deps.fixturesEnabled) throw new AppError('NOT_FOUND', 'Fixtures are not enabled.');
      if (!FIXTURE_NAME.test(fixtureName)) throw new AppError('NOT_FOUND', 'Fixture not found.');
      const known = (await provider.listFixtures()).some((f) => f.name === fixtureName);
      if (!known) throw new AppError('NOT_FOUND', 'Fixture not found.');
      return connect(
        orgId,
        subject,
        {
          provider: 'local_fixture',
          providerRepoId: `fixture:${fixtureName}`,
          githubInstallationId: null,
          fullName: `fixtures/${fixtureName}`,
          defaultBranch: 'main',
          isPrivate: false,
          trustedForBuild: true,
        },
        opts,
      );
    },

    async connectGithub(orgId, subject, input, opts) {
      assertCan(subject, 'repositories.connect');
      userId(subject);
      if (provider.github === null) throw new AppError('GITHUB_NOT_CONFIGURED', 'GitHub is not configured.');
      const installation = await db.forOrg(orgId).githubInstallations.get(input.installationRecordId);
      if (installation === null) throw new AppError('NOT_FOUND', 'Installation not found.');
      const remote = await provider.github.getRepository(
        Number(installation.installationId),
        input.providerRepoId,
      );
      if (remote.providerRepoId !== input.providerRepoId) throw notFound();
      return connect(
        orgId,
        subject,
        {
          provider: 'github',
          providerRepoId: remote.providerRepoId,
          githubInstallationId: installation.id,
          fullName: remote.fullName,
          defaultBranch: remote.defaultBranch,
          isPrivate: remote.private,
          trustedForBuild: false,
        },
        opts,
      );
    },

    async setTrusted(orgId, subject, repoId, trusted, opts) {
      assertCan(subject, 'repositories.trust');
      const actor = actorOf(subject.principal);
      if (actor === null) throw new AppError('UNAUTHENTICATED', 'Authentication is required.');
      return db.withTransaction(async (tx) => {
        const scoped = tx.forOrg(orgId);
        const row = await scoped.repositories.get(repoId);
        if (row === null) throw notFound();
        if (row.trustedForBuild === trusted) return row;
        const updated = await scoped.repositories.setTrusted(repoId, trusted);
        if (updated === null) throw notFound();
        await appendAudit(tx, {
          organizationId: orgId,
          actor: auditActor(actor),
          action: 'repository.trust_changed',
          target: { kind: 'repository', id: repoId },
          outcome: 'success',
          requestId: opts?.requestId ?? null,
          metadata: { trustedForBuild: trusted, previous: row.trustedForBuild, fullName: row.fullName },
        });
        return updated;
      });
    },

    async disconnect(orgId, subject, repoId, opts) {
      assertCan(subject, 'repositories.connect');
      const actor = actorOf(subject.principal);
      if (actor === null) throw new AppError('UNAUTHENTICATED', 'Authentication is required.');
      await db.withTransaction(async (tx) => {
        const scoped = tx.forOrg(orgId);
        const row = await scoped.repositories.get(repoId);
        if (row === null) throw notFound();
        if (row.disconnectedAt !== null) return;
        if ((await scoped.environments.countNotDeletedByRepository(repoId)) > 0) {
          throw new AppError('CONFLICT', 'Delete the environments of this repository first.', {
            details: [{ path: '/repoId', code: 'has_environments', message: 'Environments still exist.' }],
          });
        }
        if (!(await scoped.repositories.disconnect(repoId, clock.now()))) return;
        await appendAudit(tx, {
          organizationId: orgId,
          actor: auditActor(actor),
          action: 'repository.disconnected',
          target: { kind: 'repository', id: repoId },
          outcome: 'success',
          requestId: opts?.requestId ?? null,
          metadata: { provider: row.provider, fullName: row.fullName },
        });
        await recordDomainEvent(tx, {
          organizationId: orgId,
          type: 'repository.disconnected',
          subject: { kind: 'repository', id: repoId },
          data: { repositoryId: repoId },
        });
      });
    },

    async get(orgId, subject, repoId) {
      assertCan(subject, 'repositories.read');
      return load(orgId, repoId);
    },

    listPage(orgId, subject, filter, after, take) {
      assertCan(subject, 'repositories.read');
      return db.forOrg(orgId).repositories.listPage(filter, { after, take });
    },

    async listRefs(orgId, subject, repoId, type, page) {
      assertCan(subject, 'repositories.read');
      const repo = await load(orgId, repoId);
      if (repo.disconnectedAt !== null) throw notFound();
      return provider.listRefs(repo, type, page);
    },
  };
}
