/**
 * Permission names, exactly as in the authorization matrix. The `can()` logic arrives in CF-020.
 *
 * @see docs/security/AUTHZ_MATRIX.md#2-permission-table
 */
export const PERMISSIONS = [
  'org.read',
  'org.update',
  'members.read',
  'members.manage',
  'invitations.manage',
  'policy.read',
  'policy.update',
  'targets.read',
  'targets.manage',
  'targets.manage_aws',
  'secrets.read_names',
  'secrets.write',
  'api_keys.manage',
  'audit.read',
  'github.manage',
  'repositories.read',
  'repositories.connect',
  'repositories.trust',
  'projects.read',
  'projects.write',
  'analyses.create',
  'specs.read',
  'specs.write',
  'environments.read',
  'environments.create',
  'environments.delete',
  'environments.extend',
  'environments.force_destroy',
  'plans.create',
  'plans.cancel',
  'plans.approve_local',
  'plans.approve_aws',
  'operations.read',
  'operations.cancel',
  'operations.retry',
  'operations.reconcile',
  'ai.use',
  'webhooks.manage',
] as const;

export type Permission = (typeof PERMISSIONS)[number];
