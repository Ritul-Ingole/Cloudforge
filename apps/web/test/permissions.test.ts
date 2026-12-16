import { describe, expect, it } from 'vitest';
import { NAV_ITEMS, roleCan, visibleNavItems } from '../src/lib/org-context';
import type { UiPermission } from '../src/lib/org-context';

const WRITES: UiPermission[] = [
  'org.update',
  'members.manage',
  'invitations.manage',
  'policy.update',
  'targets.manage',
  'targets.manage_aws',
  'secrets.write',
  'api_keys.manage',
  'github.manage',
  'repositories.connect',
  'repositories.trust',
  'projects.write',
  'analyses.create',
  'specs.write',
  'environments.create',
  'environments.delete',
  'environments.extend',
  'environments.force_destroy',
  'plans.create',
  'plans.cancel',
  'plans.approve_local',
  'plans.approve_aws',
  'operations.cancel',
  'operations.retry',
  'operations.reconcile',
  'ai.use',
  'webhooks.manage',
];

// Canonical examples from docs/security/AUTHZ_MATRIX.md section 2.
describe('role permissions (UI mirror of the AUTHZ matrix)', () => {
  it('lets only the owner manage AWS targets and trust repositories', () => {
    expect(roleCan('owner', 'targets.manage_aws')).toBe(true);
    expect(roleCan('admin', 'targets.manage_aws')).toBe(false);
    expect(roleCan('owner', 'repositories.trust')).toBe(true);
    expect(roleCan('admin', 'repositories.trust')).toBe(false);
  });

  it('gives admins everything else the owner has', () => {
    expect(roleCan('admin', 'targets.manage')).toBe(true);
    expect(roleCan('admin', 'secrets.write')).toBe(true);
    expect(roleCan('admin', 'api_keys.manage')).toBe(true);
    expect(roleCan('admin', 'policy.update')).toBe(true);
    expect(roleCan('admin', 'audit.read')).toBe(true);
  });

  it('keeps developers out of secrets, API keys, audit and org administration', () => {
    for (const permission of [
      'secrets.read_names',
      'secrets.write',
      'api_keys.manage',
      'audit.read',
      'org.update',
      'members.manage',
      'policy.update',
      'targets.manage',
    ] as const) {
      expect(roleCan('developer', permission), permission).toBe(false);
    }
    expect(roleCan('developer', 'policy.read')).toBe(true);
    expect(roleCan('developer', 'targets.read')).toBe(true);
  });

  it('gives viewers no write permission at all', () => {
    for (const permission of WRITES) expect(roleCan('viewer', permission), permission).toBe(false);
    expect(roleCan('viewer', 'org.read')).toBe(true);
    expect(roleCan('viewer', 'policy.read')).toBe(true);
  });

  it('shows Audit in the sidebar only to owners and admins', () => {
    expect(NAV_ITEMS.map((i) => i.label)).toContain('Audit');
    expect(visibleNavItems('owner').map((i) => i.label)).toContain('Audit');
    expect(visibleNavItems('admin').map((i) => i.label)).toContain('Audit');
    expect(visibleNavItems('developer').map((i) => i.label)).not.toContain('Audit');
    expect(visibleNavItems('viewer').map((i) => i.label)).not.toContain('Audit');
  });
});
