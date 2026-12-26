import type { EnvironmentStatus } from '@cloudforge/contracts';
import { DEFAULT_ORG_POLICY, OrgPolicySettingsSchema } from '@cloudforge/contracts';
import type { CostStatus, CreateEnvironmentRequest, PrincipalRef } from '@cloudforge/contracts';
import { AppError, newId } from '@cloudforge/core';
import { appendAudit, recordDomainEvent } from '@cloudforge/db';
import type {
  Db,
  DomainEventRow,
  EnvironmentSort,
  EnvironmentWithRefs,
  ResourceRow,
  TxDb,
} from '@cloudforge/db';
import { normalizeSpec, parseSpecYaml } from '@cloudforge/spec';
import type { ServiceDeps } from '../deps.js';
import { assertCan } from '../domain/authz.js';
import type { AuthzSubject } from '../domain/authz.js';
import { assertTransition } from '../domain/state-machines.js';
import { actorOf, auditActor } from './audit-actor.js';

/** An environment row with what the DTO needs besides the row. */
export type EnvironmentView = {
  row: EnvironmentWithRefs;
  /** Cost of the last applied plan, or null when nothing was applied. */
  cost: { hourlyUsd: string | null; status: CostStatus } | null;
  createdBy: PrincipalRef;
};

export type EnvironmentService = {
  create(
    orgId: string,
    subject: AuthzSubject,
    input: CreateEnvironmentRequest,
    opts?: { requestId?: string | null },
  ): Promise<EnvironmentView>;
  get(orgId: string, subject: AuthzSubject, id: string): Promise<EnvironmentView>;
  /**
   * The view a write answers with. It does not check `environments.read`, because a caller may hold the write and not
   * the read (an API key with `environments:write`). Call it only after the guarded write on the same id succeeded.
   */
  viewAfterWrite(orgId: string, id: string): Promise<EnvironmentView>;
  listPage(
    orgId: string,
    subject: AuthzSubject,
    filter: {
      projectId?: string | undefined;
      statuses: EnvironmentStatus[];
      targetId?: string | undefined;
      namePrefix?: string | undefined;
      includeDeleted: boolean;
    },
    sort: EnvironmentSort,
    after: { k: string; id: string } | null,
    take: number,
  ): Promise<EnvironmentView[]>;
  listResources(orgId: string, subject: AuthzSubject, id: string): Promise<ResourceRow[]>;
  listEvents(
    orgId: string,
    subject: AuthzSubject,
    id: string,
    afterSeq: number,
    limit: number,
  ): Promise<{ items: DomainEventRow[]; nextAfterSeq: number | null }>;
};

const HOUR_MS = 3_600_000;

/**
 * The creator of a row as a {@link PrincipalRef}. Missing users and keys become a system reference
 * so a deleted account never breaks a read.
 */
export async function principalRef(
  db: Pick<Db | TxDb, 'global' | 'forOrg'>,
  organizationId: string,
  who: { userId: string | null; apiKeyId: string | null },
): Promise<PrincipalRef> {
  if (who.userId !== null) {
    const user = await db.global.users.findById(who.userId);
    if (user !== null) return { kind: 'user', id: user.id, displayName: user.displayName };
  }
  if (who.apiKeyId !== null) {
    const key = await db.forOrg(organizationId).apiKeys.get(who.apiKeyId);
    if (key !== null) return { kind: 'api_key', id: key.id, displayName: key.name };
  }
  return { kind: 'system', id: null, displayName: 'System' };
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002';
}

const notFound = (what: string): AppError => new AppError('NOT_FOUND', `${what} not found.`);

/**
 * Environment use cases: create, read, list, resources and events.
 *
 * @see docs/specs/API.md#8-environments
 */
export function createEnvironmentService(deps: ServiceDeps): EnvironmentService {
  const { db, clock } = deps;

  async function viewsOf(orgId: string, rows: EnvironmentWithRefs[]): Promise<EnvironmentView[]> {
    const planIds = [
      ...new Set(rows.flatMap((r) => (r.lastAppliedPlanId === null ? [] : [r.lastAppliedPlanId]))),
    ];
    const plans = planIds.length === 0 ? [] : await db.forOrg(orgId).plans.getMany(planIds);
    const planById = new Map(plans.map((p) => [p.id, p]));
    const refs = new Map<string, PrincipalRef>();
    const views: EnvironmentView[] = [];
    for (const row of rows) {
      const key = `${row.createdByUserId ?? ''}|${row.createdByApiKeyId ?? ''}`;
      let createdBy = refs.get(key);
      if (createdBy === undefined) {
        createdBy = await principalRef(db, orgId, {
          userId: row.createdByUserId,
          apiKeyId: row.createdByApiKeyId,
        });
        refs.set(key, createdBy);
      }
      const plan = row.lastAppliedPlanId === null ? undefined : planById.get(row.lastAppliedPlanId);
      views.push({
        row,
        cost:
          plan === undefined
            ? null
            : {
                hourlyUsd: plan.costHourlyUsd === null ? null : decimalText(plan.costHourlyUsd),
                status: costStatusOf(plan.costStatus),
              },
        createdBy,
      });
    }
    return views;
  }

  async function load(orgId: string, id: string): Promise<EnvironmentView> {
    const row = await db.forOrg(orgId).environments.getWithRefs(id);
    if (row === null) throw notFound('Environment');
    const [view] = await viewsOf(orgId, [row]);
    if (view === undefined) throw notFound('Environment');
    return view;
  }

  return {
    async create(orgId, subject, input, opts) {
      assertCan(subject, 'environments.create');
      const actor = actorOf(subject.principal);
      if (actor === null) throw new AppError('UNAUTHENTICATED', 'Authentication is required.');

      if (input.ref.type === 'pull_request' && !/^[1-9]\d{0,9}$/.test(input.ref.name)) {
        throw new AppError('VALIDATION_FAILED', 'The request is invalid.', {
          details: [
            { path: '/ref/name', code: 'invalid_pull_request', message: 'Must be the pull request number.' },
          ],
        });
      }

      const id = newId();
      try {
        await db.withTransaction(async (tx) => {
          const org = tx.forOrg(orgId);
          const project = await org.projects.get(input.projectId);
          if (project === null || project.archivedAt !== null) throw notFound('Project');
          const spec = await org.specs.get(input.specId);
          if (spec === null || spec.projectId !== project.id) throw notFound('Spec');
          if (spec.archivedAt !== null) throw new AppError('CONFLICT', 'The spec is archived.');
          const revision =
            input.specRevision === undefined
              ? await org.specRevisions.latest(spec.id)
              : await org.specRevisions.getByRevision(spec.id, input.specRevision);
          if (revision === null) throw notFound('Spec revision');
          const parsed = parseSpecYaml(revision.contentYaml);
          if (!parsed.ok) throw new AppError('INTERNAL', 'A stored spec revision is invalid.');
          const normalized = normalizeSpec(parsed.spec);

          const target = await org.targets.getByName(normalized.target);
          if (target === null) throw notFound('Target');
          if (!target.enabled || (target.kind === 'aws' && !target.liveEnabled)) {
            throw new AppError('TARGET_NOT_ENABLED', 'The target of this spec is not enabled.');
          }
          if (await org.environments.nameTaken(input.name)) {
            throw new AppError('CONFLICT', 'An environment with this name already exists.');
          }

          const policyRow = await org.orgPolicies.get();
          const policy =
            policyRow === null ? DEFAULT_ORG_POLICY : OrgPolicySettingsSchema.parse(policyRow.settings);
          const limit = policy.quotas.maxActiveEnvironments[target.kind];
          if ((await org.environments.countActiveByTargetKind(target.kind)) >= limit) {
            throw new AppError('QUOTA_EXCEEDED', 'The environment quota for this target kind is used up.', {
              details: [
                {
                  path: '/projectId',
                  code: 'quota_exceeded',
                  message: 'Too many active environments.',
                  meta: { kind: target.kind, limit },
                },
              ],
            });
          }

          assertTransition('environment', null, 'pending');
          const expiresAt = new Date(clock.now().getTime() + normalized.ttlHours * HOUR_MS);
          const created = await org.environments.create({
            id,
            projectId: project.id,
            targetId: target.id,
            specId: spec.id,
            name: input.name,
            refType: input.ref.type,
            refName: input.ref.name,
            pullRequestNumber: input.ref.type === 'pull_request' ? Number(input.ref.name) : null,
            ttlHours: normalized.ttlHours,
            expiresAt,
            createdByUserId: actor.kind === 'user' ? actor.userId : null,
            createdByApiKeyId: actor.kind === 'api_key' ? actor.apiKeyId : null,
          });
          await recordDomainEvent(tx, {
            organizationId: orgId,
            type: 'environment.created',
            subject: { kind: 'environment', id: created.id },
            environmentId: created.id,
            correlationId: opts?.requestId ?? null,
            data: {
              environmentId: created.id,
              projectId: project.id,
              name: created.name,
              targetKind: target.kind,
              ref: { type: input.ref.type, name: input.ref.name },
              expiresAt: expiresAt.toISOString(),
            },
          });
          await appendAudit(tx, {
            organizationId: orgId,
            actor: auditActor(actor),
            action: 'environment.created',
            target: { kind: 'environment', id: created.id },
            outcome: 'success',
            requestId: opts?.requestId ?? null,
            metadata: { name: created.name, targetKind: target.kind },
          });
        });
      } catch (err) {
        if (isUniqueViolation(err))
          throw new AppError('CONFLICT', 'An environment with this name already exists.');
        throw err;
      }
      return load(orgId, id);
    },

    async get(orgId, subject, id) {
      assertCan(subject, 'environments.read');
      return load(orgId, id);
    },

    viewAfterWrite: (orgId, id) => load(orgId, id),

    async listPage(orgId, subject, filter, sort, after, take) {
      assertCan(subject, 'environments.read');
      const org = db.forOrg(orgId);
      if (filter.projectId !== undefined && (await org.projects.get(filter.projectId)) === null) {
        throw notFound('Project');
      }
      const rows = await org.environments.listPage(
        {
          includeDeleted: filter.includeDeleted,
          statuses: filter.statuses,
          ...(filter.projectId === undefined ? {} : { projectId: filter.projectId }),
          ...(filter.targetId === undefined ? {} : { targetId: filter.targetId }),
          ...(filter.namePrefix === undefined ? {} : { namePrefix: filter.namePrefix }),
        },
        sort,
        { after, take },
      );
      return viewsOf(orgId, rows);
    },

    async listResources(orgId, subject, id) {
      assertCan(subject, 'environments.read');
      const org = db.forOrg(orgId);
      if ((await org.environments.get(id)) === null) throw notFound('Environment');
      return org.resources.listByEnvironment(id);
    },

    async listEvents(orgId, subject, id, afterSeq, limit) {
      assertCan(subject, 'environments.read');
      const org = db.forOrg(orgId);
      if ((await org.environments.get(id)) === null) throw notFound('Environment');
      const items = await org.domainEvents.listByEnvironment(id, BigInt(afterSeq), limit);
      const last = items.at(-1);
      return { items, nextAfterSeq: items.length === limit && last !== undefined ? Number(last.seq) : null };
    },
  };
}

const COST_STATUS_VALUES: readonly CostStatus[] = ['exact', 'estimated', 'provisional', 'partial', 'unknown'];

/** The stored `cost_status` text as a {@link CostStatus}; anything else is `unknown`. */
export function costStatusOf(value: string): CostStatus {
  return COST_STATUS_VALUES.find((s) => s === value) ?? 'unknown';
}

/** A stored decimal as text without trailing zeros (`0.500000` becomes `0.5`, `2.000000` becomes `2`). */
export function decimalText(value: { toFixed(digits: number): string }): string {
  const text = value.toFixed(6);
  return text.replace(/\.?0+$/, '');
}
