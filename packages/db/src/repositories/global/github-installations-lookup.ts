import type { Client, GithubInstallationRow } from '../../types.js';

/**
 * Resolves an installation to its organization. Only webhook handling uses this, because a webhook
 * arrives before any tenant is known (ADR-0005 item 6).
 */
export function githubInstallationsLookupRepository(c: Client) {
  return {
    findByInstallationId(installationId: bigint): Promise<GithubInstallationRow | null> {
      return c.githubInstallation.findUnique({ where: { installationId } });
    },
    /** Marks an installation deleted. Returns false when it is unknown or already deleted. */
    async markDeleted(installationId: bigint, at: Date): Promise<boolean> {
      const result = await c.githubInstallation.updateMany({
        where: { installationId, deletedAt: null },
        data: { deletedAt: at },
      });
      return result.count === 1;
    },
    /** Sets (a date) or clears (null) the suspension. Returns false when unknown or deleted. */
    async setSuspended(installationId: bigint, at: Date | null): Promise<boolean> {
      const result = await c.githubInstallation.updateMany({
        where: { installationId, deletedAt: null },
        data: { suspendedAt: at },
      });
      return result.count === 1;
    },
  };
}

export type GithubInstallationsLookupRepository = ReturnType<typeof githubInstallationsLookupRepository>;
