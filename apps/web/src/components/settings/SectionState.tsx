'use client';

import { ApiError } from '@cloudforge/api-client';
import type { ReactNode } from 'react';
import { describeError } from '../../lib/errors';
import { Banner } from '../ui/banner';
import { Button } from '../ui/button';
import { ErrorState } from '../ui/error-state';
import { Skeleton } from '../ui/skeleton';

/** The loading and error states of a query (the empty state is up to the section). */
export function QueryBoundary<T>({
  query,
  children,
}: {
  query: { isPending: boolean; error: unknown; data: T | undefined; refetch: () => unknown };
  children: (data: T) => ReactNode;
}) {
  if (query.data !== undefined) return <>{children(query.data)}</>;
  if (query.isPending) {
    return (
      <div aria-busy="true" className="flex flex-col gap-2">
        <span className="sr-only">Loading…</span>
        <Skeleton className="h-8 w-full" />
        <Skeleton className="h-8 w-full" />
        <Skeleton className="h-8 w-2/3" />
      </div>
    );
  }
  const view = describeError(query.error);
  return (
    <ErrorState
      title={view.title}
      message={view.message}
      requestId={view.requestId}
      {...(view.retryable
        ? {
            onRetry: () => {
              void query.refetch();
            },
          }
        : {})}
    />
  );
}

/** What a user without access sees in place of a section. The data is never requested. */
export function ForbiddenState() {
  return <ErrorState title="Access denied" message="You don't have permission to view this section." />;
}

const MESSAGES: Record<string, string> = {
  LAST_OWNER: 'An organization needs at least one owner.',
};

/** Shows the failure of a mutation inline, with the request ID. A 403 reads as "no permission". */
export function MutationError({ error }: { error: unknown }) {
  if (error === null || error === undefined) return null;
  const view = describeError(error);
  const known = error instanceof ApiError ? MESSAGES[error.code] : undefined;
  return (
    <Banner variant="danger" title={view.title}>
      <p>{known ?? view.message}</p>
      {view.requestId === null ? null : (
        <p className="text-sm text-text-muted">
          Request ID: <code className="font-mono">{view.requestId}</code>
        </p>
      )}
    </Banner>
  );
}

export function isVersionConflict(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'VERSION_CONFLICT';
}

/** Shown when the server says someone else changed the resource first. */
export function ConflictBanner({ onReload }: { onReload: () => void }) {
  return (
    <Banner variant="warning" title="This was changed by someone else">
      <p>Reload to see the latest version before making your change again.</p>
      <Button variant="secondary" size="sm" className="mt-2" onClick={onReload}>
        Reload
      </Button>
    </Banner>
  );
}
