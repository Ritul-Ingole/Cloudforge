'use client';

import { useQueryClient } from '@tanstack/react-query';
import { ChevronDown, LogOut, User } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useApi } from '../../lib/api';
import { Button } from '../ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import { Timestamp } from '../ui/timestamp';
import { useToast } from '../ui/toast';
import { describeError } from '../../lib/errors';
import { useSession } from './session-gate';

export function UserMenu() {
  const session = useSession();
  const api = useApi();
  const router = useRouter();
  const queryClient = useQueryClient();
  const toast = useToast();
  const name = session.user.displayName;

  async function signOut() {
    try {
      await api.signOut();
      queryClient.clear();
      router.push('/sign-in');
    } catch (error) {
      toast.push(describeError(error).message, 'danger');
    }
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" aria-label={`User menu for ${name}`}>
          <User aria-hidden="true" className="size-4" />
          <span className="hidden max-w-32 truncate md:inline">{name}</span>
          <ChevronDown aria-hidden="true" className="size-3.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuLabel>
          <span className="block font-medium text-text">{name}</span>
          {session.user.email === null ? null : <span className="block">{session.user.email}</span>}
          <span className="block">
            Session ends <Timestamp value={session.expiresAt} />
          </span>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onSelect={() => {
            void signOut();
          }}
        >
          <LogOut aria-hidden="true" className="size-4" />
          Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
