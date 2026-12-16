import { AppError } from '@cloudforge/core';
import type { ProjectWithAnalysis } from '@cloudforge/db';
import { normalizeRelativePath } from '@cloudforge/spec';
import type { ServiceDeps } from '../deps.js';
import { assertCan } from '../domain/authz.js';
import type { AuthzSubject } from '../domain/authz.js';
import { actorOf } from './audit-actor.js';

export type ProjectService = {
  create(
    orgId: string,
    subject: AuthzSubject,
    input: { repositoryId: string; name: string; slug?: string | undefined; rootPath?: string | undefined },
  ): Promise<ProjectWithAnalysis>;
  get(orgId: string, subject: AuthzSubject, id: string): Promise<ProjectWithAnalysis>;
  listPage(
    orgId: string,
    subject: AuthzSubject,
    filter: { repositoryId?: string | undefined; includeArchived: boolean },
    sort: 'name' | '-createdAt',
    after: { k: string; id: string } | null,
    take: number,
  ): Promise<ProjectWithAnalysis[]>;
  rename(orgId: string, subject: AuthzSubject, id: string, name: string): Promise<ProjectWithAnalysis>;
  /** Blocked while non-deleted environments use the project; archiving twice changes nothing. */
  archive(orgId: string, subject: AuthzSubject, id: string): Promise<ProjectWithAnalysis>;
};

const SLUG = /^[a-z][a-z0-9-]{1,38}[a-z0-9]$/;
const MAX_SLUG = 40;

/** Lowercase, runs of other characters become one `-`, leading non-letters and trailing `-` go, cut to 40. */
export function slugFromName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^[^a-z]+/, '')
    .replace(/-+$/, '')
    .slice(0, MAX_SLUG);
}

function invalid(path: string, code: string, message: string): AppError {
  return new AppError('VALIDATION_FAILED', 'The request is invalid.', { details: [{ path, code, message }] });
}

const notFound = (): AppError => new AppError('NOT_FOUND', 'Project not found.');
const slugTaken = (): AppError =>
  new AppError('CONFLICT', 'A project with this slug already exists.', {
    details: [{ path: '/slug', code: 'slug_taken', message: 'A project with this slug already exists.' }],
  });

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002';
}

/**
 * Project use cases.
 *
 * @see docs/specs/API.md#7-repositories-projects-analyses-and-specs
 */
export function createProjectService(deps: ServiceDeps): ProjectService {
  const { db, clock } = deps;

  async function load(orgId: string, id: string): Promise<ProjectWithAnalysis> {
    const row = await db.forOrg(orgId).projects.get(id);
    if (row === null) throw notFound();
    return row;
  }

  return {
    async create(orgId, subject, input) {
      assertCan(subject, 'projects.write');
      const actor = actorOf(subject.principal);
      if (actor === null) throw new AppError('UNAUTHENTICATED', 'Authentication is required.');

      const slug = input.slug ?? slugFromName(input.name);
      if (!SLUG.test(slug)) {
        throw invalid(
          input.slug === undefined ? '/name' : '/slug',
          'invalid_slug',
          'The slug must be 3-40 characters: lowercase letters, digits and "-", starting with a letter.',
        );
      }
      const normalized = normalizeRelativePath(input.rootPath ?? '.');
      if (!normalized.ok)
        throw invalid('/rootPath', 'invalid_root_path', 'Must be a relative path inside the repository.');

      try {
        return await db.withTransaction(async (tx) => {
          const scoped = tx.forOrg(orgId);
          const repo = await scoped.repositories.get(input.repositoryId);
          if (repo === null || repo.disconnectedAt !== null)
            throw new AppError('NOT_FOUND', 'Repository not found.');
          if ((await scoped.projects.getBySlug(slug)) !== null) throw slugTaken();
          return scoped.projects.create({
            repositoryId: repo.id,
            name: input.name,
            slug,
            rootPath: normalized.path,
            createdByUserId: actor.kind === 'user' ? actor.userId : null,
          });
        });
      } catch (err) {
        if (isUniqueViolation(err)) throw slugTaken();
        throw err;
      }
    },

    async get(orgId, subject, id) {
      assertCan(subject, 'projects.read');
      return load(orgId, id);
    },

    async listPage(orgId, subject, filter, sort, after, take) {
      assertCan(subject, 'projects.read');
      const scoped = db.forOrg(orgId);
      if (
        filter.repositoryId !== undefined &&
        (await scoped.repositories.get(filter.repositoryId)) === null
      ) {
        throw new AppError('NOT_FOUND', 'Repository not found.');
      }
      return scoped.projects.listPage(
        {
          includeArchived: filter.includeArchived,
          ...(filter.repositoryId === undefined ? {} : { repositoryId: filter.repositoryId }),
        },
        sort,
        { after, take },
      );
    },

    async rename(orgId, subject, id, name) {
      assertCan(subject, 'projects.write');
      if (!(await db.forOrg(orgId).projects.rename(id, name))) throw notFound();
      return load(orgId, id);
    },

    async archive(orgId, subject, id) {
      assertCan(subject, 'projects.write');
      await db.withTransaction(async (tx) => {
        const scoped = tx.forOrg(orgId);
        const row = await scoped.projects.get(id);
        if (row === null) throw notFound();
        if (row.archivedAt !== null) return;
        if ((await scoped.environments.countNotDeletedByProject(id)) > 0) {
          throw new AppError('CONFLICT', 'Delete the environments of this project first.', {
            details: [{ path: '/projectId', code: 'has_environments', message: 'Environments still exist.' }],
          });
        }
        await scoped.projects.archive(id, clock.now());
      });
      return load(orgId, id);
    },
  };
}
