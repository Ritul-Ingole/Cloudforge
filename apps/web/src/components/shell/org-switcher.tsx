'use client';

import { Building2, ChevronDown } from 'lucide-react';
import Link from 'next/link';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import { STORAGE_KEYS, useOrg, writeStorage } from '../../lib/org-context';
import { useSession } from './session-gate';

/** Lists the user's organizations; choosing one opens it and remembers the slug. */
export function OrgSwitcher() {
  const org = useOrg();
  const session = useSession();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="secondary" aria-label={`Organization: ${org.name}. Switch organization`}>
          <Building2 aria-hidden="true" className="size-4" />
          <span className="max-w-40 truncate">{org.name}</span>
          <ChevronDown aria-hidden="true" className="size-3.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuLabel>Organizations</DropdownMenuLabel>
        {session.memberships.map((m) => (
          <DropdownMenuItem
            key={m.organization.id}
            asChild
            onSelect={() => {
              writeStorage(STORAGE_KEYS.lastOrg, m.organization.slug);
            }}
          >
            <Link
              href={`/o/${m.organization.slug}`}
              aria-current={m.organization.slug === org.slug ? 'true' : undefined}
            >
              <span className="flex-1 truncate">{m.organization.name}</span>
              <Badge>{m.role}</Badge>
            </Link>
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <Link href="/onboarding">Create organization</Link>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
