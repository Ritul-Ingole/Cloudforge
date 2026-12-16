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
 * Sidebar visibility. This mirrors the permission table in docs/security/AUTHZ_MATRIX.md section 2
 * for the read permissions the sidebar needs; the API stays the authority. Update both together.
 */
const READ_PERMISSIONS: Record<Role, readonly string[]> = {
  owner: ['org.read', 'projects.read', 'environments.read', 'repositories.read', 'audit.read'],
  admin: ['org.read', 'projects.read', 'environments.read', 'repositories.read', 'audit.read'],
  developer: ['org.read', 'projects.read', 'environments.read', 'repositories.read'],
  viewer: ['org.read', 'projects.read', 'environments.read', 'repositories.read'],
};

export type NavItem = {
  label: string;
  segment: string;
  permission: string;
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
  return NAV_ITEMS.filter((item) => READ_PERMISSIONS[role].includes(item.permission));
}

/** Whether the role holds a read permission shown in the UI. */
export function roleHas(role: Role, permission: string): boolean {
  return READ_PERMISSIONS[role].includes(permission);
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
