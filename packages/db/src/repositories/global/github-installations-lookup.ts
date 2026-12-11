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
  };
}

export type GithubInstallationsLookupRepository = ReturnType<typeof githubInstallationsLookupRepository>;
