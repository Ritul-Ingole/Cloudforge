import { newId } from '@cloudforge/core';
import type { Client, SecretRow } from '../../types.js';

/**
 * Sealed secrets of one organization, addressed by `(scopeKey, name)`. The repository stores bytes
 * as given; sealing and opening happen in the secret box. `listNames` never returns ciphertext.
 */
export function secretsRepository(c: Client, organizationId: string) {
  return {
    async upsert(input: {
      scopeKey: string;
      name: string;
      ciphertext: Uint8Array<ArrayBuffer>;
      keyVersion: number;
      createdByUserId?: string;
    }): Promise<{ id: string; scopeKey: string; name: string; keyVersion: number; updatedAt: Date }> {
      const { scopeKey, name, ciphertext, keyVersion, createdByUserId } = input;
      return c.secret.upsert({
        where: { organizationId_scopeKey_name: { organizationId, scopeKey, name } },
        create: {
          id: newId(),
          organizationId,
          scopeKey,
          name,
          ciphertext,
          keyVersion,
          ...(createdByUserId === undefined ? {} : { createdByUserId }),
        },
        update: { ciphertext, keyVersion },
        select: { id: true, scopeKey: true, name: true, keyVersion: true, updatedAt: true },
      });
    },
    get(scopeKey: string, name: string): Promise<SecretRow | null> {
      return c.secret.findUnique({
        where: { organizationId_scopeKey_name: { organizationId, scopeKey, name } },
      });
    },
    async listNames(scopeKey: string): Promise<string[]> {
      const rows = await c.secret.findMany({
        where: { organizationId, scopeKey },
        select: { name: true },
        orderBy: { name: 'asc' },
      });
      return rows.map((row) => row.name);
    },
    async delete(scopeKey: string, name: string): Promise<boolean> {
      const result = await c.secret.deleteMany({ where: { organizationId, scopeKey, name } });
      return result.count === 1;
    },
  };
}

export type SecretsRepository = ReturnType<typeof secretsRepository>;
