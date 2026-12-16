'use client';

import { useQuery } from '@tanstack/react-query';
import type { SessionDto } from '@cloudforge/contracts';
import { useRouter } from 'next/navigation';
import { createContext, useContext, useEffect } from 'react';
import type { ReactNode } from 'react';
import { useApi } from '../../lib/api';
import { describeError, isUnauthenticated } from '../../lib/errors';
import { pickOrgSlug, readStorage, STORAGE_KEYS } from '../../lib/org-context';
import { qk } from '../../lib/query-keys';
import { ErrorState } from '../ui/error-state';
import { Skeleton } from '../ui/skeleton';

const SessionContext = createContext<SessionDto | null>(null);

export function useSession(): SessionDto {
  const session = useContext(SessionContext);
  if (session === null) throw new Error('useSession must be used inside <SessionGate>');
  return session;
}

/**
 * - `any`: just needs a session.
 * - `member`: needs at least one membership, else goes to onboarding.
 * - `no-member`: for onboarding; members go to their organization.
 * A 401 sends the user to sign-in with the current path as `returnTo`. The session (and its CSRF
 * token) lives only in the query cache and in memory.
 */
export type SessionGateMode = 'any' | 'member' | 'no-member';

function LoadingPage() {
  return (
    <main
      id="main-content"
      tabIndex={-1}
      aria-busy="true"
      className="mx-auto flex max-w-3xl flex-col gap-3 p-6"
    >
      <span className="sr-only">Loading…</span>
      <Skeleton className="h-8 w-48" />
      <Skeleton className="h-24 w-full" />
      <Skeleton className="h-24 w-full" />
    </main>
  );
}

export function SessionGate({ mode = 'any', children }: { mode?: SessionGateMode; children: ReactNode }) {
  const api = useApi();
  const router = useRouter();
  const query = useQuery({ queryKey: qk.session, queryFn: () => api.fetchSession() });
  const { data, error, refetch } = query;
  const unauthenticated = isUnauthenticated(error);

  let redirectTo: string | null = null;
  if (unauthenticated) redirectTo = 'sign-in';
  else if (data !== undefined) {
    if (mode === 'member' && data.memberships.length === 0) redirectTo = '/onboarding';
    if (mode === 'no-member' && data.memberships.length > 0) {
      redirectTo = `/o/${pickOrgSlug(data, readStorage(STORAGE_KEYS.lastOrg)) ?? ''}`;
    }
  }

  useEffect(() => {
    if (redirectTo === null) return;
    if (redirectTo === 'sign-in') {
      const returnTo = window.location.pathname + window.location.search;
      router.replace(`/sign-in?returnTo=${encodeURIComponent(returnTo)}`);
    } else {
      router.replace(redirectTo);
    }
  }, [redirectTo, router]);

  if (redirectTo !== null || (data === undefined && error === null)) return <LoadingPage />;
  if (data === undefined) {
    const view = describeError(error);
    return (
      <main id="main-content" tabIndex={-1}>
        <ErrorState
          title={view.title}
          message={view.message}
          requestId={view.requestId}
          {...(view.retryable
            ? {
                onRetry: () => {
                  void refetch();
                },
              }
            : {})}
        />
      </main>
    );
  }
  return <SessionContext.Provider value={data}>{children}</SessionContext.Provider>;
}
