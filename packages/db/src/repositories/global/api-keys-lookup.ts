import type { Client } from '../../types.js';

/**
 * Finds an API key by its public `keyId` before the organization is known. Only bearer
 * authentication uses it; it returns what is needed to verify the secret and to switch to
 * `forOrg(organizationId)`, and nothing else.
 */
export function apiKeysLookupRepository(c: Client) {
  return {
    findByKeyId(keyId: string): Promise<{
      id: string;
      organizationId: string;
      secretHash: string;
      scopes: string[];
      expiresAt: Date | null;
      revokedAt: Date | null;
    } | null> {
      return c.apiKey.findUnique({
        where: { keyId },
        select: {
          id: true,
          organizationId: true,
          secretHash: true,
          scopes: true,
          expiresAt: true,
          revokedAt: true,
        },
      });
    },
  };
}

export type ApiKeysLookupRepository = ReturnType<typeof apiKeysLookupRepository>;
