import type { ApiKeyScope, OrgPolicySettings, Role, TargetKind } from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';

/**
 * Permission names, exactly as in the authorization matrix. The tables below are checked against a
 * copy of the matrix by `test/authz.test.ts`.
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

/** Grants every role holds without conditions (a check mark in the matrix). */
export const ROLE_PERMISSIONS: Readonly<Record<Role, readonly Permission[]>> = {
  owner: [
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
  ],
  admin: [
    'org.read',
    'org.update',
    'members.read',
    'policy.read',
    'policy.update',
    'targets.read',
    'targets.manage',
    'secrets.read_names',
    'secrets.write',
    'api_keys.manage',
    'audit.read',
    'github.manage',
    'repositories.read',
    'repositories.connect',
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
  ],
  developer: [
    'org.read',
    'members.read',
    'policy.read',
    'targets.read',
    'repositories.read',
    'projects.read',
    'projects.write',
    'analyses.create',
    'specs.read',
    'specs.write',
    'environments.read',
    'environments.create',
    'environments.extend',
    'plans.create',
    'plans.cancel',
    'operations.read',
    'operations.cancel',
    'operations.retry',
    'ai.use',
  ],
  viewer: [
    'org.read',
    'members.read',
    'policy.read',
    'targets.read',
    'repositories.read',
    'projects.read',
    'specs.read',
    'environments.read',
    'operations.read',
  ],
};

/** Grants that depend on a condition (c1 to c3 in the matrix notes). */
export const ROLE_CONDITIONAL_PERMISSIONS: Readonly<
  Record<Role, readonly { permission: Permission; condition: 'c1' | 'c2' | 'c3' }[]>
> = {
  owner: [],
  admin: [
    { permission: 'members.manage', condition: 'c1' },
    { permission: 'invitations.manage', condition: 'c1' },
  ],
  developer: [
    { permission: 'environments.delete', condition: 'c2' },
    { permission: 'plans.approve_local', condition: 'c3' },
  ],
  viewer: [],
};

/** Permissions each API key scope grants (AUTH_AND_TENANCY section 5). */
export const API_KEY_SCOPE_PERMISSIONS: Readonly<Record<ApiKeyScope, readonly Permission[]>> = {
  read: [
    'org.read',
    'members.read',
    'policy.read',
    'targets.read',
    'repositories.read',
    'projects.read',
    'specs.read',
    'environments.read',
    'operations.read',
  ],
  'environments:write': [
    'projects.write',
    'analyses.create',
    'specs.write',
    'environments.create',
    'environments.delete',
    'environments.extend',
    'plans.create',
    'plans.cancel',
    'operations.cancel',
    'operations.retry',
  ],
  'plans:approve-local': ['plans.approve_local'],
  'webhooks:manage': ['webhooks.manage'],
};

/**
 * Who is acting. `anonymous` never holds a permission.
 *
 * @see docs/specs/AUTH_AND_TENANCY.md#1-request-context
 */
export type Principal =
  | { kind: 'user'; userId: string; sessionId: string; isDevUser: boolean }
  | { kind: 'api_key'; apiKeyId: string; organizationId: string; scopes: ApiKeyScope[] }
  | { kind: 'anonymous' };

export type AuthzSubject = { principal: Principal; role: Role | null; orgPolicy: OrgPolicySettings };

/**
 * The thing a permission is exercised on. `member.targetRole` is a role being touched: the current
 * role of a member, the role being granted, or the role of an invitation.
 */
export type AuthzResource =
  | { kind: 'organization' }
  | { kind: 'environment'; createdByUserId: string | null; createdByApiKeyId: string | null }
  | { kind: 'plan'; targetKind: TargetKind; createdByUserId: string | null }
  | { kind: 'member'; targetRole: Role }
  | { kind: 'generic' };

type Decision = 'allow' | 'deny' | 'self_approval';

/**
 * Evaluates a condition (c1 to c3). Without a resource the check is coarse: it answers whether the
 * subject could ever hold the permission, and the code that loads the resource must check again.
 */
function conditionHolds(
  condition: 'c1' | 'c2' | 'c3',
  subject: AuthzSubject,
  resource: AuthzResource | undefined,
): boolean {
  switch (condition) {
    case 'c1':
      // Admins cannot change or remove an owner, and cannot grant or invite the owner role.
      return resource?.kind !== 'member' || resource.targetRole !== 'owner';
    case 'c2':
      // Developers may delete only environments they created.
      if (resource?.kind !== 'environment') return true;
      return subject.principal.kind === 'user' && resource.createdByUserId === subject.principal.userId;
    case 'c3':
      return subject.orgPolicy.developersCanApproveLocalTargets;
  }
}

function evaluate(subject: AuthzSubject, permission: Permission, resource?: AuthzResource): Decision {
  const { principal } = subject;
  if (principal.kind === 'anonymous') return 'deny';

  if (principal.kind === 'api_key') {
    // Keys act through scopes only. No scope grants plans.approve_aws or any management permission.
    return principal.scopes.some((scope) => API_KEY_SCOPE_PERMISSIONS[scope].includes(permission))
      ? 'allow'
      : 'deny';
  }

  if (subject.role === null) return 'deny';
  const conditional = ROLE_CONDITIONAL_PERMISSIONS[subject.role].find((g) => g.permission === permission);
  const granted =
    ROLE_PERMISSIONS[subject.role].includes(permission) ||
    (conditional !== undefined && conditionHolds(conditional.condition, subject, resource));
  if (!granted) return 'deny';

  const approving = permission === 'plans.approve_local' || permission === 'plans.approve_aws';
  if (
    approving &&
    resource?.kind === 'plan' &&
    subject.orgPolicy.requireSeparateApprover &&
    resource.createdByUserId === principal.userId
  ) {
    return 'self_approval';
  }
  return 'allow';
}

/**
 * True when the subject holds the permission. Pass the `resource` whenever one is loaded; leaving it
 * out gives the coarse answer used before the resource is known.
 *
 * @see docs/specs/AUTH_AND_TENANCY.md#6-authorization
 */
export function can(subject: AuthzSubject, permission: Permission, resource?: AuthzResource): boolean {
  return evaluate(subject, permission, resource) === 'allow';
}

/**
 * Throws `SELF_APPROVAL_FORBIDDEN`, `SCOPE_INSUFFICIENT` (API keys) or `FORBIDDEN` (users) when
 * {@link can} is false.
 */
export function assertCan(subject: AuthzSubject, permission: Permission, resource?: AuthzResource): void {
  const decision = evaluate(subject, permission, resource);
  if (decision === 'allow') return;
  if (decision === 'self_approval') {
    throw new AppError('SELF_APPROVAL_FORBIDDEN', 'This organization requires a separate approver.');
  }
  if (subject.principal.kind === 'api_key') {
    throw new AppError('SCOPE_INSUFFICIENT', 'The API key does not have the required scope.');
  }
  throw new AppError('FORBIDDEN', 'You do not have permission to perform this action.');
}
