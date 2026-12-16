'use client';

import type { Role, SessionDto } from '@cloudforge/contracts';
import { createContext, useContext, useSyncExternalStore } from 'react';

/**
 * Browser storage is limited to three non-sensitive keys: the theme (written by next-themes under
 * `theme`), the sidebar state and the last-used organization slug. Nothing from the session, no
 * token and no CSRF token may ever be stored (FRONTEND.md section 4). A test enforces this list.
 */
export const STORAGE_KEYS = {
  theme: 'theme',
  sidebar: 'cf:sidebar',
  lastOrg: 'cf:last-org',
} as const;

export function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeStorage(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Storage can be blocked or full; the preference is simply not remembered.
  }
}

const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener('storage', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', listener);
  };
}

/** A localStorage value as React state: `null` on the server and until the browser has read it. */
export function useStoredValue(key: string): [string | null, (value: string) => void] {
  const value = useSyncExternalStore(
    subscribe,
    () => readStorage(key),
    () => null,
  );
  return [
    value,
    (next) => {
      writeStorage(key, next);
      listeners.forEach((listener) => {
        listener();
      });
    },
  ];
}

const noopSubscribe = () => () => undefined;

/** False during server rendering and hydration, true afterwards (avoids hydration mismatches). */
export function useIsClient(): boolean {
  return useSyncExternalStore(
    noopSubscribe,
    () => true,
    () => false,
  );
}

export type Membership = SessionDto['memberships'][number];

export type OrgContextValue = { orgId: string; slug: string; name: string; role: Role };

/** Finds the organization for a URL slug among the session's memberships; null for an unknown slug. */
export function resolveOrg(session: SessionDto, slug: string): OrgContextValue | null {
  const found = session.memberships.find((m) => m.organization.slug === slug);
  return found === undefined
    ? null
    : {
        orgId: found.organization.id,
        slug: found.organization.slug,
        name: found.organization.name,
        role: found.role,
      };
}

/** The organization to open at `/`: the last-used slug if still a membership, else the first. */
export function pickOrgSlug(session: SessionDto, lastUsed: string | null): string | null {
  const last = session.memberships.find((m) => m.organization.slug === lastUsed);
  return (last ?? session.memberships[0])?.organization.slug ?? null;
}

/**
 * What each role may do, mirroring the permission table in docs/security/AUTHZ_MATRIX.md section 2.
 * This only decides what the UI shows; the API stays the authority and every request can still
 * answer 403. Update both together.
 *
 * Conditional grants: admins hold `members.manage` and `invitations.manage` with condition c1
 * (never for the owner role; the members screen enforces that). `environments.delete` (c2) and
 * `plans.approve_local` (c3) for developers are left out because the UI cannot evaluate them.
 */
const OWNER_PERMISSIONS = [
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

export type UiPermission = (typeof OWNER_PERMISSIONS)[number];

const ROLE_PERMISSIONS: Record<Role, readonly UiPermission[]> = {
  owner: OWNER_PERMISSIONS,
  admin: OWNER_PERMISSIONS.filter((p) => p !== 'targets.manage_aws' && p !== 'repositories.trust'),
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

/** Whether the role holds the permission (cosmetic: hides controls, never replaces the API check). */
export function roleCan(role: Role, permission: UiPermission): boolean {
  return ROLE_PERMISSIONS[role].includes(permission);
}

export type NavItem = {
  label: string;
  segment: string;
  permission: UiPermission;
  icon: 'home' | 'folder' | 'server' | 'scroll' | 'settings' | 'plug';
};

/** Sidebar items in order. There is no Operations item (FRONTEND.md section 3). */
export const NAV_ITEMS: readonly NavItem[] = [
  { label: 'Overview', segment: '', permission: 'org.read', icon: 'home' },
  { label: 'Projects', segment: 'projects', permission: 'projects.read', icon: 'folder' },
  { label: 'Environments', segment: 'environments', permission: 'environments.read', icon: 'server' },
  { label: 'Audit', segment: 'audit', permission: 'audit.read', icon: 'scroll' },
  { label: 'Settings', segment: 'settings', permission: 'org.read', icon: 'settings' },
  { label: 'Integrations', segment: 'integrations', permission: 'repositories.read', icon: 'plug' },
];

export function visibleNavItems(role: Role): NavItem[] {
  return NAV_ITEMS.filter((item) => roleCan(role, item.permission));
}

export const OrgContext = createContext<OrgContextValue | null>(null);

export function useOrg(): OrgContextValue {
  const org = useContext(OrgContext);
  if (org === null) throw new Error('useOrg must be used inside the organization layout');
  return org;
}

/** Slug generated from an organization name: lowercase letters, digits and single hyphens, max 40. */
export function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
}

/** Accepts only same-site relative paths for `returnTo`; anything else becomes `/`. */
export function safeReturnTo(value: string | null | undefined): string {
  if (value === null || value === undefined) return '/';
  return value.startsWith('/') && !value.startsWith('//') && !value.includes('\\') ? value : '/';
}
