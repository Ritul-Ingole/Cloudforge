import { clientOf } from './tx.js';
import type { TxDb } from './tx.js';

/**
 * Locks the owner memberships of one organization until the transaction ends and returns their user
 * IDs (ordered, so concurrent callers lock in the same order). A caller that checks "is this the last
 * owner" after this call sees a result no other transaction can change meanwhile.
 *
 * @see docs/specs/AUTH_AND_TENANCY.md#6-authorization
 */
export async function lockOwnerMemberships(tx: TxDb, organizationId: string): Promise<string[]> {
  const rows = await clientOf(tx).$queryRaw<{ user_id: string }[]>`
    SELECT user_id::text AS user_id
    FROM memberships
    WHERE organization_id = ${organizationId}::uuid AND role = 'owner'
    ORDER BY user_id
    FOR UPDATE`;
  return rows.map((r) => r.user_id);
}
