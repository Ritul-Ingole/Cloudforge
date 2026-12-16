/**
 * Organization ID used as the idempotency scope of routes that have no organization yet
 * (`POST /v1/orgs`). `idempotency_records.organization_id` has no foreign key, so this is valid.
 */
export const NIL_ORG_ID = '00000000-0000-0000-0000-000000000000';
