'use client';

import { ApiError } from '@cloudforge/api-client';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense } from 'react';
import { SessionGate } from '../../../components/shell/session-gate';
import { Banner } from '../../../components/ui/banner';
import { Button } from '../../../components/ui/button';
import { ErrorState } from '../../../components/ui/error-state';
import { useApi } from '../../../lib/api';
import { describeError } from '../../../lib/errors';
import { STORAGE_KEYS, writeStorage } from '../../../lib/org-context';
import { qk } from '../../../lib/query-keys';

function messageFor(error: unknown): string | null {
  if (!(error instanceof ApiError)) return null;
  switch (error.code) {
    case 'INVITATION_INVALID':
      return 'This invitation is not valid. Ask for a new one.';
    case 'INVITATION_EXPIRED':
      return 'This invitation has expired. Ask an administrator to send a new one.';
    case 'CONFLICT':
      return 'You are already a member of this organization.';
    default:
      return null;
  }
}

function AcceptContent() {
  const api = useApi();
  const router = useRouter();
  const queryClient = useQueryClient();
  const token = useSearchParams().get('token');

  const accept = useMutation({
    mutationFn: (value: string) => api.client.acceptInvitation({ token: value }),
    onSuccess: async (org) => {
      await queryClient.refetchQueries({ queryKey: qk.session });
      writeStorage(STORAGE_KEYS.lastOrg, org.slug);
      router.push(`/o/${org.slug}`);
    },
  });

  if (token === null || token === '') {
    return (
      <main id="main-content" tabIndex={-1}>
        <ErrorState
          title="Invitation link is incomplete"
          message="The link has no invitation token. Open the full link you received."
        />
      </main>
    );
  }

  const known = messageFor(accept.error);
  const view = accept.error === null ? null : describeError(accept.error);
  return (
    <main id="main-content" tabIndex={-1} className="mx-auto flex min-h-screen max-w-md items-center p-4">
      <div className="flex w-full flex-col gap-4 rounded-md border border-border bg-surface p-6">
        <h1 className="text-xl font-semibold">Join organization</h1>
        <p className="text-text-muted">You have been invited to join an organization on CloudForge.</p>
        {view === null ? null : (
          <Banner variant="danger" title={known === null ? view.title : 'Cannot accept this invitation'}>
            <p>{known ?? view.message}</p>
            {view.requestId === null ? null : (
              <p className="text-sm text-text-muted">
                Request ID: <code className="font-mono">{view.requestId}</code>
              </p>
            )}
            {accept.error instanceof ApiError && accept.error.code === 'CONFLICT' ? (
              <Link href="/" className="underline">
                Go to your organizations
              </Link>
            ) : null}
          </Banner>
        )}
        <div className="flex gap-2">
          <Button
            disabled={accept.isPending}
            onClick={() => {
              accept.mutate(token);
            }}
          >
            {accept.isPending ? 'Joining…' : 'Accept'}
          </Button>
          <Button
            variant="secondary"
            onClick={() => {
              router.push('/');
            }}
          >
            Cancel
          </Button>
        </div>
      </div>
    </main>
  );
}

export default function AcceptInvitationPage() {
  return (
    <SessionGate mode="any">
      <Suspense fallback={null}>
        <AcceptContent />
      </Suspense>
    </SessionGate>
  );
}
