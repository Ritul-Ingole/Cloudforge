// Created by CF-030 for webhook handling; CF-031 and CF-041 extend this file, they must not recreate it.
import type { Client, RepositoryRow } from '../../types.js';

/**
 * Connected source repositories of one organization. Only the methods webhook handling needs exist
 * so far. Every query carries `organizationId`.
 */
export function repositoriesRepository(c: Client, organizationId: string) {
  return {
    /** A connected (not disconnected) GitHub repository of one installation. */
    findConnectedGithub(githubInstallationId: string, providerRepoId: string): Promise<RepositoryRow | null> {
      return c.repository.findFirst({
        where: {
          organizationId,
          provider: 'github',
          githubInstallationId,
          providerRepoId,
          disconnectedAt: null,
        },
      });
    },
    /** Disconnects every still-connected repository of an installation. Returns how many changed. */
    async disconnectByInstallation(githubInstallationId: string, at: Date): Promise<number> {
      const result = await c.repository.updateMany({
        where: { organizationId, githubInstallationId, disconnectedAt: null },
        data: { disconnectedAt: at },
      });
      return result.count;
    },
    /** Disconnects the named repositories of an installation. Returns how many changed. */
    async disconnectByProviderRepoIds(
      githubInstallationId: string,
      providerRepoIds: string[],
      at: Date,
    ): Promise<number> {
      const result = await c.repository.updateMany({
        where: {
          organizationId,
          provider: 'github',
          githubInstallationId,
          providerRepoId: { in: providerRepoIds },
          disconnectedAt: null,
        },
        data: { disconnectedAt: at },
      });
      return result.count;
    },
  };
}

export type RepositoriesRepository = ReturnType<typeof repositoriesRepository>;
