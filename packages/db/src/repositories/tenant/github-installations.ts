// Created by CF-031 for repository and project APIs; later tasks extend this file, they must not recreate it.
import { newId } from '@cloudforge/core';
import type { Client, GithubInstallationRow } from '../../types.js';

export type InstallationFields = {
  accountLogin: string;
  accountType: string;
  repositorySelection: 'all' | 'selected';
  permissions: Record<string, string>;
  suspendedAt: Date | null;
};

/** GitHub App installations linked to one organization. Every query carries `organizationId`. */
export function githubInstallationsTenantRepository(c: Client, organizationId: string) {
  return {
    /** Installations that are not deleted, oldest first. */
    list(): Promise<GithubInstallationRow[]> {
      return c.githubInstallation.findMany({
        where: { organizationId, deletedAt: null },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
    },
    /** One installation of this organization that is not deleted. */
    get(id: string): Promise<GithubInstallationRow | null> {
      return c.githubInstallation.findFirst({ where: { organizationId, id, deletedAt: null } });
    },
    /**
     * Links an installation to this organization, or refreshes it when it is already linked here
     * (clearing a deletion mark). The caller must have checked that no other organization owns it;
     * the unique index on the installation ID is the final guard and rejects with `P2002`.
     */
    async upsert(
      installationId: bigint,
      fields: InstallationFields,
    ): Promise<{ row: GithubInstallationRow; created: boolean }> {
      const existing = await c.githubInstallation.findFirst({ where: { organizationId, installationId } });
      if (existing !== null) {
        const row = await c.githubInstallation.update({
          where: { id: existing.id },
          data: { ...fields, deletedAt: null },
        });
        return { row, created: false };
      }
      const row = await c.githubInstallation.create({
        data: { id: newId(), organizationId, installationId, ...fields },
      });
      return { row, created: true };
    },
  };
}

export type GithubInstallationsTenantRepository = ReturnType<typeof githubInstallationsTenantRepository>;
