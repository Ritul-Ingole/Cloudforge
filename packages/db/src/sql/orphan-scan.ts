import type { Db } from '../db.js';
import { clientOf } from '../tx.js';
import type { TxDb } from '../tx.js';

export type OwnerRef = { organizationId: string; environmentId: string };

export type OwnerState = OwnerRef & {
  organizationExists: boolean;
  /** `null` when the environment row does not exist. */
  environmentStatus: string | null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * For each (organization, environment) pair taken from resource labels: does the organization exist, and
 * which status does the environment row have. Pairs that are not UUIDs are skipped (they cannot name a row).
 * Read-only: the scan decides what is an orphan, and re-checks nothing else here.
 *
 * @see docs/specs/TERRAFORM_EXECUTION.md#9-orphan-detection
 */
export async function lookupOwners(db: Db | TxDb, pairs: readonly OwnerRef[]): Promise<OwnerState[]> {
  const valid = pairs.filter((p) => UUID.test(p.organizationId) && UUID.test(p.environmentId));
  if (valid.length === 0) return [];
  const orgs = valid.map((p) => p.organizationId);
  const envs = valid.map((p) => p.environmentId);
  const rows = await clientOf(db).$queryRaw<
    { organization_id: string; environment_id: string; org_exists: boolean; status: string | null }[]
  >`
    SELECT p.org::text AS organization_id, p.env::text AS environment_id,
           (o.id IS NOT NULL) AS org_exists, e.status::text AS status
      FROM unnest(${orgs}::uuid[], ${envs}::uuid[]) AS p(org, env)
      LEFT JOIN organizations o ON o.id = p.org
      LEFT JOIN environments e ON e.organization_id = p.org AND e.id = p.env`;
  return rows.map((r) => ({
    organizationId: r.organization_id,
    environmentId: r.environment_id,
    organizationExists: r.org_exists,
    environmentStatus: r.status,
  }));
}
