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
    }): Promise<{
      id: string;
      scopeKey: string;
      name: string;
      keyVersion: number;
      createdAt: Date;
      updatedAt: Date;
    }> {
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
        select: { id: true, scopeKey: true, name: true, keyVersion: true, createdAt: true, updatedAt: true },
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
    /** Names and timestamps of one scope, without ciphertext. */
    list(scopeKey: string): Promise<{ name: string; createdAt: Date; updatedAt: Date }[]> {
      return c.secret.findMany({
        where: { organizationId, scopeKey },
        select: { name: true, createdAt: true, updatedAt: true },
        orderBy: { name: 'asc' },
      });
    },
    /**
     * True when a plan in one of `statuses` has the IR secret key `"org:<name>"` in its document.
     * Names match `^[a-z][a-z0-9-]{1,62}$`, so the LIKE pattern cannot contain wildcards.
     */
    async isReferencedByPlan(name: string, statuses: readonly string[]): Promise<boolean> {
      if (!/^[a-z][a-z0-9-]{1,62}$/.test(name)) throw new Error('Invalid secret name');
      const pattern = `%"org:${name}"%`;
      const rows = await c.$queryRaw<{ hit: number }[]>`
        SELECT 1 AS hit FROM plans
        WHERE organization_id = ${organizationId}::uuid
          AND status = ANY(${[...statuses]}::"PlanStatus"[])
          AND document::text LIKE ${pattern}
        LIMIT 1`;
      return rows.length > 0;
    },
    async delete(scopeKey: string, name: string): Promise<boolean> {
      const result = await c.secret.deleteMany({ where: { organizationId, scopeKey, name } });
      return result.count === 1;
    },
  };
}

export type SecretsRepository = ReturnType<typeof secretsRepository>;
