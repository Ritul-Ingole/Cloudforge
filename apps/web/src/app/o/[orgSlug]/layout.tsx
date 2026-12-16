import type { ReactNode } from 'react';
import { AppShell } from '../../../components/shell/app-shell';
import { SessionGate } from '../../../components/shell/session-gate';

export default async function OrgLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ orgSlug: string }>;
}) {
  const { orgSlug } = await params;
  return (
    <SessionGate mode="member">
      <AppShell slug={orgSlug}>{children}</AppShell>
    </SessionGate>
  );
}
