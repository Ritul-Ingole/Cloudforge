import { OrgPolicySettingsSchema } from '../../json-schemas.js';
import type { OrgPolicySettings } from '../../json-schemas.js';
import type { Client, OrgPolicyRow } from '../../types.js';

/** The single policy row of one organization. Settings are validated before every write. */
export function orgPoliciesRepository(c: Client, organizationId: string) {
  return {
    get(): Promise<OrgPolicyRow | null> {
      return c.orgPolicy.findUnique({ where: { organizationId } });
    },
    async create(settings: OrgPolicySettings, updatedByUserId?: string): Promise<OrgPolicyRow> {
      return await c.orgPolicy.create({
        data: {
          organizationId,
          settings: OrgPolicySettingsSchema.parse(settings),
          ...(updatedByUserId === undefined ? {} : { updatedByUserId }),
        },
      });
    },
    /**
     * Replaces the settings when the stored version equals `expectedVersion` and bumps the version.
     * Returns null when the policy is missing or the version moved on (the caller reports a conflict).
     */
    async update(
      settings: OrgPolicySettings,
      expectedVersion: number,
      updatedByUserId?: string,
    ): Promise<OrgPolicyRow | null> {
      const rows = await c.orgPolicy.updateManyAndReturn({
        where: { organizationId, version: expectedVersion },
        data: {
          settings: OrgPolicySettingsSchema.parse(settings),
          version: { increment: 1 },
          ...(updatedByUserId === undefined ? {} : { updatedByUserId }),
        },
      });
      return rows[0] ?? null;
    },
  };
}

export type OrgPoliciesRepository = ReturnType<typeof orgPoliciesRepository>;
