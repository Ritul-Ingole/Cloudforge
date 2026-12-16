'use client';

import {
  FolderGit2,
  Home,
  PanelLeftClose,
  PanelLeftOpen,
  Plug,
  ScrollText,
  Server,
  Settings,
} from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Button } from '../ui/button';
import { cn } from '../ui/cn';
import { STORAGE_KEYS, useOrg, useStoredValue, visibleNavItems } from '../../lib/org-context';
import type { NavItem } from '../../lib/org-context';

const ICONS = {
  home: Home,
  folder: FolderGit2,
  server: Server,
  scroll: ScrollText,
  settings: Settings,
  plug: Plug,
} as const;

/** The navigation list, shared by the sidebar and the mobile drawer. */
export function NavList({
  label,
  collapsed = false,
  onNavigate,
}: {
  label: string;
  collapsed?: boolean;
  onNavigate?: () => void;
}) {
  const org = useOrg();
  const pathname = usePathname();
  const base = `/o/${org.slug}`;
  const items: NavItem[] = visibleNavItems(org.role);
  return (
    <nav aria-label={label}>
      <ul className="flex flex-col gap-1">
        {items.map((item) => {
          const href = item.segment === '' ? base : `${base}/${item.segment}`;
          const active = item.segment === '' ? pathname === base : pathname.startsWith(href);
          const Icon = ICONS[item.icon];
          return (
            <li key={item.label}>
              <Link
                href={href}
                title={item.label}
                aria-current={active ? 'page' : undefined}
                {...(onNavigate === undefined ? {} : { onClick: onNavigate })}
                className={cn(
                  'flex h-9 items-center gap-2 rounded-md px-2.5 hover:bg-surface-2',
                  active && 'bg-surface-2 font-medium',
                )}
              >
                <Icon aria-hidden="true" className="size-4 shrink-0" />
                <span className={collapsed ? 'sr-only' : 'sr-only xl:not-sr-only'}>{item.label}</span>
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

/**
 * Left navigation: 240 px from 1280 px up, a 56 px icon rail below that, hidden under 768 px (the
 * top bar opens a drawer instead). The collapsed choice is remembered in browser storage.
 */
export function Sidebar() {
  const [stored, setStored] = useStoredValue(STORAGE_KEYS.sidebar);
  const collapsed = stored === 'collapsed';
  return (
    <aside
      className={cn(
        'hidden shrink-0 flex-col gap-2 border-r border-border bg-surface p-2 md:flex',
        collapsed ? 'w-14' : 'w-14 xl:w-60',
      )}
    >
      <NavList label="Primary" collapsed={collapsed} />
      <Button
        variant="ghost"
        size="sm"
        className="mt-auto hidden xl:inline-flex"
        aria-pressed={collapsed}
        aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
        onClick={() => {
          setStored(collapsed ? 'expanded' : 'collapsed');
        }}
      >
        {collapsed ? (
          <PanelLeftOpen aria-hidden="true" className="size-4" />
        ) : (
          <PanelLeftClose aria-hidden="true" className="size-4" />
        )}
        {collapsed ? null : <span>Collapse</span>}
      </Button>
    </aside>
  );
}
