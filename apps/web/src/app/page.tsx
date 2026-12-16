'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';
import { SessionGate, useSession } from '../components/shell/session-gate';
import { Skeleton } from '../components/ui/skeleton';
import { STORAGE_KEYS, pickOrgSlug, readStorage } from '../lib/org-context';

/** Sends the user to the last-used (or first) organization, or to onboarding when they have none. */
function HomeRedirect() {
  const session = useSession();
  const router = useRouter();
  useEffect(() => {
    const slug = pickOrgSlug(session, readStorage(STORAGE_KEYS.lastOrg));
    router.replace(slug === null ? '/onboarding' : `/o/${slug}`);
  }, [session, router]);
  return (
    <main id="main-content" tabIndex={-1} aria-busy="true" className="p-6">
      <span className="sr-only">Opening your organization…</span>
      <Skeleton className="h-8 w-48" />
    </main>
  );
}

export default function HomePage() {
  return (
    <SessionGate mode="any">
      <HomeRedirect />
    </SessionGate>
  );
}
