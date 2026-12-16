import { DEFAULT_ORG_POLICY } from '@cloudforge/contracts';
import type { Role } from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import { appendAudit } from '@cloudforge/db';
import type { OrganizationRow } from '@cloudforge/db';
import type { Actor, ServiceDeps } from '../deps.js';
import { auditActor } from './audit-actor.js';

export type OrganizationService = {
  /** Creates the organization, its owner membership, default policy v1 and default targets in one transaction. */
  create(
    actor: Actor,
    input: { name: string; slug: string },
    opts?: { requestId?: string | null },
  ): Promise<OrganizationRow>;
  listForUser(userId: string): Promise<(OrganizationRow & { role: Role })[]>;
  /** One organization by id, for callers already resolved to it (users and API keys). */
  get(orgId: string): Promise<OrganizationRow>;
  update(
    orgId: string,
    actor: Actor,
    input: { name: string },
    opts?: { requestId?: string | null },
  ): Promise<OrganizationRow>;
};

// Default targets of a new organization (API section 6 note). Config values are the defaults of
// TERRAFORM_EXECUTION section 3: simulator delays 200/100/100/100 ms without faults, 2 concurrent applies.
const SIMULATED_CONFIG = {
  kind: 'simulated',
  delays: { buildMs: 200, planMs: 100, applyMsPerResource: 100, healthMs: 100 },
  faults: [],
} as const;
const LOCAL_DOCKER_CONFIG = { kind: 'local_docker', maxConcurrentApplies: 2 } as const;

function slugTaken(): AppError {
  return new AppError('CONFLICT', 'The slug is already taken.', {
    details: [{ path: '/slug', code: 'slug_taken', message: 'The slug is already taken.' }],
  });
}

/**
 * Organization use cases.
 *
 * @see docs/specs/API.md#6-organizations-and-administration
 */
export function createOrganizationService(
  deps: ServiceDeps & { localDockerEnabled: boolean },
): OrganizationService {
  const { db } = deps;

  return {
    async create(actor, input, opts) {
      if (actor.kind !== 'user') {
        throw new AppError('FORBIDDEN', 'Only a signed-in user can create an organization.');
      }
      if ((await db.global.organizations.findBySlug(input.slug)) !== null) throw slugTaken();
      try {
        return await db.withTransaction(async (tx) => {
          const org = await tx.global.organizations.create({ slug: input.slug, name: input.name });
          const scoped = tx.forOrg(org.id);
          await scoped.memberships.create({ userId: actor.userId, role: 'owner' });
          await scoped.orgPolicies.create(DEFAULT_ORG_POLICY, actor.userId);
          await scoped.targets.create({ name: 'sim', kind: 'simulated', config: SIMULATED_CONFIG });
          if (deps.localDockerEnabled) {
            await scoped.targets.create({ name: 'local', kind: 'local_docker', config: LOCAL_DOCKER_CONFIG });
          }
          await appendAudit(tx, {
            organizationId: org.id,
            actor: auditActor(actor),
            action: 'org.created',
            target: { kind: 'organization', id: org.id },
            outcome: 'success',
            requestId: opts?.requestId ?? null,
            metadata: { slug: input.slug },
          });
          return org;
        });
      } catch (err) {
        // Two requests can race past the check above; the loser hits the unique index and rolls back.
        if ((await db.global.organizations.findBySlug(input.slug)) !== null) throw slugTaken();
        throw err;
      }
    },

    async listForUser(userId) {
      const rows = await db.global.organizations.listByMember(userId);
      return rows.map((r) => ({ ...r.organization, role: r.role }));
    },

    async get(orgId) {
      const org = await db.global.organizations.findById(orgId);
      if (org === null) throw new AppError('NOT_FOUND', 'Organization not found.');
      return org;
    },

    update(orgId, actor, input, opts) {
      return db.withTransaction(async (tx) => {
        const org = await tx.global.organizations.update(orgId, { name: input.name });
        if (org === null) throw new AppError('NOT_FOUND', 'Organization not found.');
        await appendAudit(tx, {
          organizationId: org.id,
          actor: auditActor(actor),
          action: 'org.updated',
          target: { kind: 'organization', id: org.id },
          outcome: 'success',
          requestId: opts?.requestId ?? null,
        });
        return org;
      });
    },
  };
}
