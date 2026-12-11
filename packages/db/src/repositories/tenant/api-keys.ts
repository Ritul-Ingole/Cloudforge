import { newId } from '@cloudforge/core';
import type { Client, ApiKeyRow } from '../../types.js';

/** API keys of one organization. Only the hash of the secret is stored. */
export function apiKeysRepository(c: Client, organizationId: string) {
  return {
    create(input: {
      name: string;
      keyId: string;
      secretHash: string;
      scopes: string[];
      createdByUserId: string;
      expiresAt?: Date;
    }): Promise<ApiKeyRow> {
      const { expiresAt, ...rest } = input;
      return c.apiKey.create({
        data: { id: newId(), organizationId, ...rest, ...(expiresAt === undefined ? {} : { expiresAt }) },
      });
    },
    get(id: string): Promise<ApiKeyRow | null> {
      return c.apiKey.findUnique({ where: { organizationId_id: { organizationId, id } } });
    },
    list(): Promise<ApiKeyRow[]> {
      return c.apiKey.findMany({
        where: { organizationId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      });
    },
    /** Revokes a key that is not revoked yet. Returns false when nothing changed. */
    async revoke(id: string, at: Date): Promise<boolean> {
      const result = await c.apiKey.updateMany({
        where: { organizationId, id, revokedAt: null },
        data: { revokedAt: at },
      });
      return result.count === 1;
    },
    async touchLastUsed(id: string, at: Date): Promise<boolean> {
      const result = await c.apiKey.updateMany({ where: { organizationId, id }, data: { lastUsedAt: at } });
      return result.count === 1;
    },
  };
}

export type ApiKeysRepository = ReturnType<typeof apiKeysRepository>;
