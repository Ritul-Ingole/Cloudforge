'use client';

import { ChevronRight } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { NAV_ITEMS, useOrg } from '../../lib/org-context';

/** Organization name, then the section the current URL is in. */
export function Breadcrumb() {
  const org = useOrg();
  const pathname = usePathname();
  const base = `/o/${org.slug}`;
  const rest = pathname.startsWith(base) ? pathname.slice(base.length).split('/').filter(Boolean) : [];
  const section = NAV_ITEMS.find((item) => item.segment === (rest[0] ?? ''));
  const crumbs = [
    { label: org.name, href: base },
    ...(rest.length > 0
      ? [{ label: section?.label ?? rest[0] ?? '', href: `${base}/${rest[0] ?? ''}` }]
      : []),
  ];
  return (
    <nav aria-label="Breadcrumb" className="hidden min-w-0 md:block">
      <ol className="flex items-center gap-1 text-sm text-text-muted">
        {crumbs.map((crumb, index) => {
          const last = index === crumbs.length - 1;
          return (
            <li key={crumb.href} className="flex items-center gap-1">
              {index > 0 ? <ChevronRight aria-hidden="true" className="size-3.5" /> : null}
              {last ? (
                <span aria-current="page" className="truncate text-text">
                  {crumb.label}
                </span>
              ) : (
                <Link href={crumb.href} className="truncate hover:underline">
                  {crumb.label}
                </Link>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
