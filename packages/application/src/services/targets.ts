import { TargetConfigSchema } from '@cloudforge/contracts';
import type { TargetAvailability, TargetConfig, TargetKind } from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import { appendAudit } from '@cloudforge/db';
import type { TargetRow } from '@cloudforge/db';
import type { ServiceDeps } from '../deps.js';
import { assertCan } from '../domain/authz.js';
import type { AuthzSubject } from '../domain/authz.js';
import { actorOf, auditActor } from './audit-actor.js';
import type { TargetAvailabilityProbe } from './target-availability.js';

/** A target row with its parsed config and honest availability. */
export type TargetView = { row: TargetRow; config: TargetConfig; availability: TargetAvailability };

export type TargetService = {
  list(orgId: string, subject: AuthzSubject): Promise<TargetView[]>;
  get(orgId: string, subject: AuthzSubject, id: string): Promise<TargetView>;
  /** `aws` targets need `targets.manage_aws`, checked against the requested kind. */
  create(
    orgId: string,
    subject: AuthzSubject,
    input: { name: string; kind: TargetKind; config: TargetConfig },
    opts?: { requestId?: string | null },
  ): Promise<TargetView>;
  /**
   * Updates a target. Authorization uses the stored kind. `ifMatch` is compared with `config_version`
   * in the UPDATE itself; a config change bumps it.
   */
  update(
    orgId: string,
    subject: AuthzSubject,
    id: string,
    ifMatch: number,
    patch: {
      enabled?: boolean | undefined;
      config?: TargetConfig | undefined;
      liveEnabled?: boolean | undefined;
    },
    opts?: { requestId?: string | null },
  ): Promise<TargetView>;
};

function invalid(path: string, code: string, message: string): AppError {
  return new AppError('VALIDATION_FAILED', 'The request is invalid.', { details: [{ path, code, message }] });
}

/**
 * Target use cases.
 *
 * @see docs/specs/API.md#6-organizations-and-administration
 */
export function createTargetService(
  deps: ServiceDeps & {
    probe: TargetAvailabilityProbe;
    simulatorFaultsEnabled: boolean;
    allowedRegions: readonly string[];
  },
): TargetService {
  const { db, probe } = deps;

  async function view(row: TargetRow): Promise<TargetView> {
    const parsed = TargetConfigSchema.safeParse(row.config);
    if (!parsed.success) throw new AppError('INTERNAL', 'Stored target configuration is invalid.');
    const availability = await probe.check({
      kind: row.kind,
      config: parsed.data,
      liveEnabled: row.liveEnabled,
    });
    return { row, config: parsed.data, availability };
  }

  function checkConfig(config: TargetConfig): void {
    if (config.kind === 'simulated' && config.faults.length > 0 && !deps.simulatorFaultsEnabled) {
      throw invalid(
        '/config/faults',
        'faults_disabled',
        'Simulator faults are not enabled in this deployment.',
      );
    }
    if (config.kind === 'aws') {
      const bad = config.allowedRegions.filter((r) => !deps.allowedRegions.includes(r));
      if (bad.length > 0 || !deps.allowedRegions.includes(config.region)) {
        throw invalid('/config/allowedRegions', 'region_not_allowed', 'A region is not allowed here.');
      }
    }
  }

  return {
    async list(orgId, subject) {
      assertCan(subject, 'targets.read');
      return await Promise.all((await db.forOrg(orgId).targets.list()).map(view));
    },

    async get(orgId, subject, id) {
      assertCan(subject, 'targets.read');
      const row = await db.forOrg(orgId).targets.get(id);
      if (row === null) throw new AppError('NOT_FOUND', 'Target not found.');
      return await view(row);
    },

    async create(orgId, subject, input, opts) {
      assertCan(subject, 'targets.manage');
      if (input.kind === 'aws') assertCan(subject, 'targets.manage_aws');
      const actor = actorOf(subject.principal);
      if (actor === null || actor.kind !== 'user') {
        throw new AppError('FORBIDDEN', 'Only a user can create a target.');
      }
      if (input.config.kind !== input.kind)
        throw invalid('/config/kind', 'kind_mismatch', 'Must equal kind.');
      checkConfig(input.config);
      const row = await db.withTransaction(async (tx) => {
        const scoped = tx.forOrg(orgId);
        if ((await scoped.targets.getByName(input.name)) !== null) {
          throw new AppError('CONFLICT', 'A target with this name already exists.', {
            details: [
              { path: '/name', code: 'name_taken', message: 'A target with this name already exists.' },
            ],
          });
        }
        const created = await scoped.targets
          .create({ name: input.name, kind: input.kind, config: input.config })
          .catch((e: unknown) => {
            // A concurrent create with the same name loses on the unique index.
            if (typeof e === 'object' && e !== null && 'code' in e && e.code === 'P2002') {
              throw new AppError('CONFLICT', 'A target with this name already exists.');
            }
            throw e;
          });
        await appendAudit(tx, {
          organizationId: orgId,
          actor: auditActor(actor),
          action: 'target.created',
          target: { kind: 'deployment_target', id: created.id },
          outcome: 'success',
          requestId: opts?.requestId ?? null,
          metadata: { name: created.name, kind: created.kind },
        });
        return created;
      });
      return await view(row);
    },

    async update(orgId, subject, id, ifMatch, patch, opts) {
      assertCan(subject, 'targets.manage');
      const actor = actorOf(subject.principal);
      if (actor === null || actor.kind !== 'user') {
        throw new AppError('FORBIDDEN', 'Only a user can update a target.');
      }
      const row = await db.withTransaction(async (tx) => {
        const scoped = tx.forOrg(orgId);
        const existing = await scoped.targets.get(id);
        if (existing === null) throw new AppError('NOT_FOUND', 'Target not found.');
        // Authorization follows the stored kind, never the request body.
        if (existing.kind === 'aws') assertCan(subject, 'targets.manage_aws');
        if (patch.liveEnabled !== undefined && subject.role !== 'owner') {
          throw new AppError('FORBIDDEN', 'Only an owner can change liveEnabled.');
        }
        if (patch.liveEnabled !== undefined && existing.kind !== 'aws') {
          throw new AppError('TARGET_NOT_ENABLED', 'Live provisioning is only available for aws targets.');
        }
        if (patch.config !== undefined) {
          if (patch.config.kind !== existing.kind) {
            throw invalid('/config/kind', 'kind_immutable', 'The kind of a target cannot change.');
          }
          checkConfig(patch.config);
        }
        const updated = await scoped.targets.updateIfVersion(id, ifMatch, {
          ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
          ...(patch.liveEnabled === undefined ? {} : { liveEnabled: patch.liveEnabled }),
          ...(patch.config === undefined ? {} : { config: patch.config, configVersion: { increment: 1 } }),
        });
        if (updated === null) {
          throw new AppError('VERSION_CONFLICT', 'The target changed since it was read. Fetch it again.');
        }
        const changed = [
          ...(patch.enabled !== undefined && patch.enabled !== existing.enabled ? ['enabled'] : []),
          ...(patch.config === undefined ? [] : ['config']),
        ];
        const base = {
          organizationId: orgId,
          actor: auditActor(actor),
          target: { kind: 'deployment_target', id },
          outcome: 'success' as const,
          requestId: opts?.requestId ?? null,
        };
        if (changed.length > 0) {
          await appendAudit(tx, {
            ...base,
            action: 'target.updated',
            metadata: { name: updated.name, changed, configVersion: updated.configVersion },
          });
        }
        if (patch.liveEnabled !== undefined && patch.liveEnabled !== existing.liveEnabled) {
          await appendAudit(tx, {
            ...base,
            action: 'target.live_enabled_changed',
            metadata: { from: existing.liveEnabled, to: patch.liveEnabled },
          });
        }
        return updated;
      });
      return await view(row);
    },
  };
}
