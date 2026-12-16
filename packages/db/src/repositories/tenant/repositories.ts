// Created by CF-030 for webhook handling; CF-031 and CF-041 extend this file, they must not recreate it.
import { newId } from '@cloudforge/core';
import type { Client, RepositoryRow } from '../../types.js';

export type RepositoryFields = {
  githubInstallationId: string | null;
  fullName: string;
  defaultBranch: string;
  isPrivate: boolean;
  trustedForBuild: boolean;
  connectedByUserId: string | null;
};

/**
 * Connected source repositories of one organization. Only the methods webhook handling needs exist
 * so far. Every query carries `organizationId`.
 */
export function repositoriesRepository(c: Client, organizationId: string) {
  return {
    /** Any repository of this organization, connected or not. */
    get(id: string): Promise<RepositoryRow | null> {
      return c.repository.findFirst({ where: { organizationId, id } });
    },
    /** The row for a provider repository whatever its state, so a reconnect can revive it. */
    findByProviderRepoId(
      provider: RepositoryRow['provider'],
      providerRepoId: string,
    ): Promise<RepositoryRow | null> {
      return c.repository.findFirst({ where: { organizationId, provider, providerRepoId } });
    },
    create(
      input: RepositoryFields & { provider: RepositoryRow['provider']; providerRepoId: string },
    ): Promise<RepositoryRow> {
      return c.repository.create({ data: { id: newId(), organizationId, ...input } });
    },
    /** Reconnects a disconnected repository: same row, fresh fields, \`disconnectedAt\` cleared. */
    async revive(id: string, fields: RepositoryFields): Promise<RepositoryRow | null> {
      const rows = await c.repository.updateManyAndReturn({
        where: { organizationId, id, disconnectedAt: { not: null } },
        data: { ...fields, disconnectedAt: null },
      });
      return rows[0] ?? null;
    },
    async setTrusted(id: string, trusted: boolean): Promise<RepositoryRow | null> {
      const rows = await c.repository.updateManyAndReturn({
        where: { organizationId, id },
        data: { trustedForBuild: trusted },
      });
      return rows[0] ?? null;
    },
    /** Disconnects one connected repository. Returns false when it was not connected. */
    async disconnect(id: string, at: Date): Promise<boolean> {
      const result = await c.repository.updateMany({
        where: { organizationId, id, disconnectedAt: null },
        data: { disconnectedAt: at },
      });
      return result.count === 1;
    },
    /** Newest first, ties by id descending; \`take\` rows after the cursor position. */
    listPage(
      filter: { includeDisconnected: boolean },
      page: { after: { createdAt: Date; id: string } | null; take: number },
    ): Promise<RepositoryRow[]> {
      const { after } = page;
      return c.repository.findMany({
        where: {
          organizationId,
          ...(filter.includeDisconnected ? {} : { disconnectedAt: null }),
          ...(after === null
            ? {}
            : {
                OR: [
                  { createdAt: { lt: after.createdAt } },
                  { createdAt: after.createdAt, id: { lt: after.id } },
                ],
              }),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: page.take,
      });
    },
    /** Which of these provider repository IDs are currently connected under an installation. */
    async connectedProviderRepoIds(githubInstallationId: string, ids: string[]): Promise<Set<string>> {
      const rows = await c.repository.findMany({
        where: {
          organizationId,
          provider: 'github',
          githubInstallationId,
          providerRepoId: { in: ids },
          disconnectedAt: null,
        },
        select: { providerRepoId: true },
      });
      return new Set(rows.map((r) => r.providerRepoId));
    },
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
