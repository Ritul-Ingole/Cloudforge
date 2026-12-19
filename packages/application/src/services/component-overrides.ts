import { ComponentOverridesDocSchema } from '@cloudforge/contracts';
import type { ComponentOverridesDoc } from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import type { ServiceDeps } from '../deps.js';
import { assertCan } from '../domain/authz.js';
import type { AuthzSubject } from '../domain/authz.js';
import { actorOf } from './audit-actor.js';
import { EMPTY_OVERRIDES } from './analyses.js';

/** `version` 0 and `updatedAt` null while the project has no overrides. */
export type OverridesView = { version: number; overrides: ComponentOverridesDoc; updatedAt: Date | null };

export type ComponentOverridesService = {
  get(orgId: string, subject: AuthzSubject, projectId: string): Promise<OverridesView>;
  /** `expectedVersion` 0 creates the first version; any other mismatch gives `409 VERSION_CONFLICT`. */
  put(
    orgId: string,
    subject: AuthzSubject,
    projectId: string,
    overrides: ComponentOverridesDoc,
    expectedVersion: number,
  ): Promise<OverridesView>;
};

const notFound = (): AppError => new AppError('NOT_FOUND', 'Project not found.');
const conflict = (): AppError =>
  new AppError('VERSION_CONFLICT', 'The component overrides were changed by someone else.');

/** @see docs/specs/API.md#13-optimistic-concurrency */
export function createComponentOverridesService(deps: ServiceDeps): ComponentOverridesService {
  const { db } = deps;

  async function read(orgId: string, projectId: string): Promise<OverridesView> {
    const org = db.forOrg(orgId);
    if ((await org.projects.get(projectId)) === null) throw notFound();
    const row = await org.componentOverrides.getByProject(projectId);
    if (row === null) return { version: 0, overrides: EMPTY_OVERRIDES, updatedAt: null };
    return {
      version: row.version,
      overrides: ComponentOverridesDocSchema.parse(row.overrides),
      updatedAt: row.updatedAt,
    };
  }

  return {
    async get(orgId, subject, projectId) {
      assertCan(subject, 'projects.read');
      return read(orgId, projectId);
    },

    async put(orgId, subject, projectId, overrides, expectedVersion) {
      assertCan(subject, 'projects.write');
      const actor = actorOf(subject.principal);
      const userId = actor?.kind === 'user' ? actor.userId : null;
      await db.withTransaction(async (tx) => {
        const org = tx.forOrg(orgId);
        if ((await org.projects.get(projectId)) === null) throw notFound();
        const ok =
          expectedVersion === 0
            ? await org.componentOverrides.insert(projectId, overrides, userId)
            : await org.componentOverrides.updateIfVersion(projectId, expectedVersion, overrides, userId);
        if (!ok) throw conflict();
      });
      return read(orgId, projectId);
    },
  };
}
