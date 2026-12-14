import { DEFAULT_ORG_POLICY } from '@cloudforge/contracts';
import type { ApiKeyScope, Role } from '@cloudforge/contracts';
import { describe, expect, it } from 'vitest';
import {
  API_KEY_SCOPE_PERMISSIONS,
  PERMISSIONS,
  ROLE_CONDITIONAL_PERMISSIONS,
  ROLE_PERMISSIONS,
  assertCan,
  can,
} from '../src/index.js';
import type { AuthzSubject, Permission, Principal } from '../src/index.js';

/**
 * A copy of the table in AUTHZ_MATRIX section 2 (T-SEC-15). Columns: owner, admin, developer, viewer,
 * API key scope. The cell text is copied unchanged, so the copy can be diffed against the document.
 */
const MATRIX_TABLE = `
| \`org.read\` | ✓ | ✓ | ✓ | ✓ | \`read\` |
| \`org.update\` | ✓ | ✓ | — | — | — |
| \`members.read\` | ✓ | ✓ | ✓ | ✓ | \`read\` |
| \`members.manage\` | ✓ | (c1) | — | — | — |
| \`invitations.manage\` | ✓ | (c1) | — | — | — |
| \`policy.read\` | ✓ | ✓ | ✓ | ✓ | \`read\` |
| \`policy.update\` | ✓ | ✓ | — | — | — |
| \`targets.read\` | ✓ | ✓ | ✓ | ✓ | \`read\` |
| \`targets.manage\` | ✓ | ✓ | — | — | — |
| \`targets.manage_aws\` | ✓ | — | — | — | — |
| \`secrets.read_names\` | ✓ | ✓ | — | — | — |
| \`secrets.write\` | ✓ | ✓ | — | — | — |
| \`api_keys.manage\` | ✓ | ✓ | — | — | — |
| \`audit.read\` | ✓ | ✓ | — | — | — |
| \`github.manage\` | ✓ | ✓ | — | — | — |
| \`repositories.read\` | ✓ | ✓ | ✓ | ✓ | \`read\` |
| \`repositories.connect\` | ✓ | ✓ | — | — | — |
| \`repositories.trust\` | ✓ | — | — | — | — |
| \`projects.read\` | ✓ | ✓ | ✓ | ✓ | \`read\` |
| \`projects.write\` | ✓ | ✓ | ✓ | — | \`environments:write\` |
| \`analyses.create\` | ✓ | ✓ | ✓ | — | \`environments:write\` |
| \`specs.read\` | ✓ | ✓ | ✓ | ✓ | \`read\` |
| \`specs.write\` | ✓ | ✓ | ✓ | — | \`environments:write\` |
| \`environments.read\` | ✓ | ✓ | ✓ | ✓ | \`read\` |
| \`environments.create\` | ✓ | ✓ | ✓ | — | \`environments:write\` |
| \`environments.delete\` | ✓ | ✓ | (c2) | — | \`environments:write\` |
| \`environments.extend\` | ✓ | ✓ | ✓ | — | \`environments:write\` |
| \`environments.force_destroy\` | ✓ | ✓ | — | — | — |
| \`plans.create\` | ✓ | ✓ | ✓ | — | \`environments:write\` |
| \`plans.cancel\` | ✓ | ✓ | ✓ | — | \`environments:write\` |
| \`plans.approve_local\` | ✓ | ✓ | (c3) | — | \`plans:approve-local\` |
| \`plans.approve_aws\` | ✓ | ✓ | — | — | — (never) |
| \`operations.read\` | ✓ | ✓ | ✓ | ✓ | \`read\` |
| \`operations.cancel\` | ✓ | ✓ | ✓ | — | \`environments:write\` |
| \`operations.retry\` | ✓ | ✓ | ✓ | — | \`environments:write\` |
| \`operations.reconcile\` | ✓ | ✓ | — | — | — |
| \`ai.use\` | ✓ | ✓ | ✓ | — | — |
| \`webhooks.manage\` | ✓ | ✓ | — | — | \`webhooks:manage\` |
`;

const ROLES: Role[] = ['owner', 'admin', 'developer', 'viewer'];
const SCOPES: ApiKeyScope[] = ['read', 'environments:write', 'plans:approve-local', 'webhooks:manage'];

type Row = { permission: string; cells: Record<Role, string>; scope: string };

const rows: Row[] = MATRIX_TABLE.trim()
  .split('\n')
  .map((line) => {
    const cells = line
      .split('|')
      .slice(1, -1)
      .map((c) => c.trim());
    const [permission = '', owner = '', admin = '', developer = '', viewer = '', scope = ''] = cells;
    return {
      permission: permission.replaceAll('`', ''),
      cells: { owner, admin, developer, viewer },
      scope: scope.replaceAll('`', ''),
    };
  });

const user = (id: string): Principal => ({ kind: 'user', userId: id, sessionId: 's', isDevUser: false });
const subjectOf = (role: Role | null, policy: Partial<AuthzSubject['orgPolicy']> = {}): AuthzSubject => ({
  principal: user('u1'),
  role,
  orgPolicy: { ...DEFAULT_ORG_POLICY, ...policy },
});
const keySubject = (scopes: ApiKeyScope[]): AuthzSubject => ({
  principal: { kind: 'api_key', apiKeyId: 'k1', organizationId: 'o1', scopes },
  role: null,
  orgPolicy: DEFAULT_ORG_POLICY,
});

describe('T-SEC-15 permission tables equal the AUTHZ_MATRIX copy', () => {
  it('has 38 unique permissions in the matrix order', () => {
    expect(rows).toHaveLength(38);
    expect([...PERMISSIONS]).toEqual(rows.map((r) => r.permission));
    expect(new Set(PERMISSIONS).size).toBe(38);
  });

  it.each(ROLES)('ROLE_PERMISSIONS for %s lists exactly the unconditional grants', (role) => {
    const expected = rows.filter((r) => r.cells[role] === '✓').map((r) => r.permission);
    expect([...ROLE_PERMISSIONS[role]].sort()).toEqual(expected.sort());
  });

  it.each(ROLES)('ROLE_CONDITIONAL_PERMISSIONS for %s lists exactly the conditional grants', (role) => {
    const expected = rows
      .filter((r) => r.cells[role].startsWith('(c'))
      .map((r) => `${r.permission}:${r.cells[role].slice(1, -1)}`);
    const actual = ROLE_CONDITIONAL_PERMISSIONS[role].map((g) => `${g.permission}:${g.condition}`);
    expect(actual.sort()).toEqual(expected.sort());
  });

  it.each(SCOPES)('API_KEY_SCOPE_PERMISSIONS for %s lists exactly the matrix rows of that scope', (scope) => {
    const expected = rows.filter((r) => r.scope === scope).map((r) => r.permission);
    expect([...API_KEY_SCOPE_PERMISSIONS[scope]].sort()).toEqual(expected.sort());
  });

  it('never grants a key plans.approve_aws, member, policy, target, secret or key management', () => {
    const granted = new Set(SCOPES.flatMap((s) => API_KEY_SCOPE_PERMISSIONS[s]));
    for (const p of [
      'plans.approve_aws',
      'members.manage',
      'invitations.manage',
      'policy.update',
      'targets.manage',
      'targets.manage_aws',
      'secrets.write',
      'secrets.read_names',
      'api_keys.manage',
      'audit.read',
    ] as const) {
      expect(granted.has(p)).toBe(false);
    }
  });

  it.each(ROLES)('can() for %s answers every permission as the matrix says (coarse, no resource)', (role) => {
    for (const row of rows) {
      const cell = row.cells[role];
      const expected = cell === '—' ? false : true;
      expect(can(subjectOf(role), row.permission as Permission), `${role} ${row.permission}`).toBe(expected);
    }
  });

  it.each(SCOPES)('can() for a key with scope %s grants exactly that scope', (scope) => {
    for (const row of rows) {
      expect(can(keySubject([scope]), row.permission as Permission), `${scope} ${row.permission}`).toBe(
        row.scope === scope,
      );
    }
  });

  it('a key with no scopes holds nothing, and a key with every scope never approves AWS plans', () => {
    for (const p of PERMISSIONS) expect(can(keySubject([]), p)).toBe(false);
    expect(can(keySubject([...SCOPES]), 'plans.approve_aws')).toBe(false);
  });
});

describe('conditions', () => {
  it('c1: an admin cannot touch the owner role, an owner can', () => {
    for (const permission of ['members.manage', 'invitations.manage'] as const) {
      expect(can(subjectOf('admin'), permission, { kind: 'member', targetRole: 'owner' })).toBe(false);
      expect(can(subjectOf('admin'), permission, { kind: 'member', targetRole: 'admin' })).toBe(true);
      expect(can(subjectOf('admin'), permission, { kind: 'member', targetRole: 'viewer' })).toBe(true);
      expect(can(subjectOf('owner'), permission, { kind: 'member', targetRole: 'owner' })).toBe(true);
      expect(can(subjectOf('developer'), permission, { kind: 'member', targetRole: 'viewer' })).toBe(false);
    }
  });

  it('c2: a developer deletes only environments they created; admin and owner delete any', () => {
    const mine = { kind: 'environment', createdByUserId: 'u1', createdByApiKeyId: null } as const;
    const theirs = { kind: 'environment', createdByUserId: 'u2', createdByApiKeyId: null } as const;
    const byKey = { kind: 'environment', createdByUserId: null, createdByApiKeyId: 'k9' } as const;
    expect(can(subjectOf('developer'), 'environments.delete', mine)).toBe(true);
    expect(can(subjectOf('developer'), 'environments.delete', theirs)).toBe(false);
    expect(can(subjectOf('developer'), 'environments.delete', byKey)).toBe(false);
    expect(can(subjectOf('admin'), 'environments.delete', theirs)).toBe(true);
    expect(can(subjectOf('owner'), 'environments.delete', theirs)).toBe(true);
    expect(can(subjectOf('viewer'), 'environments.delete', mine)).toBe(false);
    expect(can(keySubject(['environments:write']), 'environments.delete', theirs)).toBe(true);
    expect(can(keySubject(['read']), 'environments.delete', theirs)).toBe(false);
  });

  it('c3: a developer approves local plans only when the org policy allows it', () => {
    expect(
      can(subjectOf('developer', { developersCanApproveLocalTargets: true }), 'plans.approve_local'),
    ).toBe(true);
    expect(
      can(subjectOf('developer', { developersCanApproveLocalTargets: false }), 'plans.approve_local'),
    ).toBe(false);
    expect(can(subjectOf('admin', { developersCanApproveLocalTargets: false }), 'plans.approve_local')).toBe(
      true,
    );
    expect(can(subjectOf('viewer'), 'plans.approve_local')).toBe(false);
    expect(can(subjectOf('developer'), 'plans.approve_aws')).toBe(false);
  });

  it('blocks self-approval when the policy requires a separate approver', () => {
    const own = { kind: 'plan', targetKind: 'simulated', createdByUserId: 'u1' } as const;
    const other = { kind: 'plan', targetKind: 'simulated', createdByUserId: 'u2' } as const;
    const strict = { requireSeparateApprover: true };
    for (const role of ['owner', 'admin', 'developer'] as const) {
      const subject = subjectOf(role, strict);
      expect(() => {
        assertCan(subject, 'plans.approve_local', own);
      }).toThrow(expect.objectContaining({ code: 'SELF_APPROVAL_FORBIDDEN' }));
      expect(can(subject, 'plans.approve_local', other)).toBe(true);
    }
    expect(can(subjectOf('owner', { requireSeparateApprover: false }), 'plans.approve_local', own)).toBe(
      true,
    );
    expect(() => {
      assertCan(subjectOf('owner', strict), 'plans.approve_aws', own);
    }).toThrow(expect.objectContaining({ code: 'SELF_APPROVAL_FORBIDDEN' }));
  });
});

describe('assertCan', () => {
  it('throws FORBIDDEN for a user, SCOPE_INSUFFICIENT for a key and passes when allowed', () => {
    expect(() => {
      assertCan(subjectOf('viewer'), 'members.manage');
    }).toThrow(expect.objectContaining({ code: 'FORBIDDEN' }));
    expect(() => {
      assertCan(keySubject(['read']), 'members.manage');
    }).toThrow(expect.objectContaining({ code: 'SCOPE_INSUFFICIENT' }));
    expect(() => {
      assertCan(subjectOf('owner'), 'members.manage');
    }).not.toThrow();
    expect(() => {
      assertCan(keySubject(['read']), 'org.read');
    }).not.toThrow();
  });

  it('denies a user without a role and an anonymous principal', () => {
    expect(can(subjectOf(null), 'org.read')).toBe(false);
    const anonymous: AuthzSubject = {
      principal: { kind: 'anonymous' },
      role: null,
      orgPolicy: DEFAULT_ORG_POLICY,
    };
    for (const p of PERMISSIONS) expect(can(anonymous, p)).toBe(false);
  });
});
