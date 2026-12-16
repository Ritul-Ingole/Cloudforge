import { AppError, newId } from '@cloudforge/core';
import type { Client, IdempotencyRecordRow } from '../../types.js';

const BEGIN_ATTEMPTS = 3;

/**
 * Idempotency records of one scope organization (the nil UUID for routes without an organization).
 * `begin` is one atomic insert that does nothing on conflict, so two identical requests can never
 * both create the record.
 *
 * @see docs/specs/API.md#12-idempotency
 */
export function idempotencyRepository(c: Client, organizationId: string) {
  return {
    /**
     * Inserts an `in_progress` record, or returns the existing one for the same
     * `(organization, principal, key)`. `created` tells which happened.
     */
    async begin(input: {
      principalKey: string;
      key: string;
      method: string;
      path: string;
      fingerprint: string;
      expiresAt: Date;
    }): Promise<{ created: boolean; record: IdempotencyRecordRow }> {
      for (let attempt = 0; attempt < BEGIN_ATTEMPTS; attempt += 1) {
        const inserted = await c.idempotencyRecord.createManyAndReturn({
          data: [{ id: newId(), organizationId, status: 'in_progress', ...input }],
          skipDuplicates: true,
        });
        const row = inserted[0];
        if (row !== undefined) return { created: true, record: row };
        const existing = await c.idempotencyRecord.findUnique({
          where: {
            organizationId_principalKey_key: {
              organizationId,
              principalKey: input.principalKey,
              key: input.key,
            },
          },
        });
        // The conflicting record can be deleted between the insert and the read; then try again.
        if (existing !== null) return { created: false, record: existing };
      }
      throw new AppError('INTERNAL', 'Could not begin the idempotency record');
    },

    /** Stores the response of a record that is still `in_progress`. Returns false when nothing changed. */
    async complete(id: string, responseStatus: number, responseBody: object): Promise<boolean> {
      const result = await c.idempotencyRecord.updateMany({
        where: { organizationId, id, status: 'in_progress' },
        data: { status: 'completed', responseStatus, responseBody: responseBody },
      });
      return result.count === 1;
    },

    async remove(id: string): Promise<boolean> {
      const result = await c.idempotencyRecord.deleteMany({ where: { organizationId, id } });
      return result.count === 1;
    },

    /** Deletes the record when it expired at or before `now`. Returns true when it was deleted. */
    async deleteIfExpired(id: string, now: Date): Promise<boolean> {
      const result = await c.idempotencyRecord.deleteMany({
        where: { organizationId, id, expiresAt: { lte: now } },
      });
      return result.count === 1;
    },
  };
}

export type IdempotencyRepository = ReturnType<typeof idempotencyRepository>;
