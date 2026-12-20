'use client';

import { notFound } from 'next/navigation';
import { useEffect } from 'react';
import type { ReactNode } from 'react';
import { OrgContext, STORAGE_KEYS, resolveOrg, writeStorage } from '../../lib/org-context';
import { RealtimeProvider } from '../../lib/use-org-events';
import { Sidebar } from './sidebar';
import { TopBar } from './top-bar';
import { useSession } from './session-gate';

/**
 * The signed-in layout for `/o/[orgSlug]`. The slug is resolved to `{orgId, role}` from the session
 * memberships; an unknown slug shows the not-found page (FRONTEND.md section 3).
 */
export function AppShell({ slug, children }: { slug: string; children: ReactNode }) {
  const session = useSession();
  const org = resolveOrg(session, slug);
  const orgSlug = org?.slug;
  useEffect(() => {
    if (orgSlug !== undefined) writeStorage(STORAGE_KEYS.lastOrg, orgSlug);
  }, [orgSlug]);
  if (org === null) notFound();
  return (
    <OrgContext.Provider value={org}>
      <RealtimeProvider>
        <div className="flex min-h-screen flex-col">
          <TopBar />
          <div className="flex min-h-0 flex-1">
            <Sidebar />
            <main id="main-content" tabIndex={-1} className="min-w-0 flex-1 p-6 focus:outline-none">
              {children}
            </main>
          </div>
        </div>
      </RealtimeProvider>
    </OrgContext.Provider>
  );
}
