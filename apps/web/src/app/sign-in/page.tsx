'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';
import type { SyntheticEvent } from 'react';
import { Banner } from '../../components/ui/banner';
import { Button, buttonVariants } from '../../components/ui/button';
import { ErrorState } from '../../components/ui/error-state';
import { Select } from '../../components/ui/select';
import { Skeleton } from '../../components/ui/skeleton';
import { useApi } from '../../lib/api';
import { describeError } from '../../lib/errors';
import { safeReturnTo } from '../../lib/org-context';
import { qk } from '../../lib/query-keys';

/** Seeded dev users (SCREENS.md S-01). Whether the form is shown at all comes from /v1/meta. */
const DEV_USERS = [
  'alice@acme.test',
  'bob@acme.test',
  'carol@acme.test',
  'dave@acme.test',
  'eve@globex.test',
] as const;

const ERROR_REASONS: Record<string, string> = {
  state_invalid: 'the sign-in request could not be verified',
  github_unavailable: 'GitHub is unavailable',
  github_not_configured: 'GitHub sign-in is not configured',
};

function SignInContent() {
  const api = useApi();
  const router = useRouter();
  const params = useSearchParams();
  const queryClient = useQueryClient();
  const returnTo = safeReturnTo(params.get('returnTo'));
  const errorParam = params.get('error');
  const [email, setEmail] = useState<string>(DEV_USERS[0]);

  const meta = useQuery({ queryKey: qk.meta, queryFn: () => api.client.getMeta() });
  // A signed-in visitor is sent on to where they were going.
  const session = useQuery({ queryKey: qk.session, queryFn: () => api.fetchSession(), retry: false });
  useEffect(() => {
    if (session.data !== undefined) router.replace(returnTo);
  }, [session.data, router, returnTo]);

  const login = useMutation({
    mutationFn: (value: string) => api.signInDev(value),
    onSuccess: (data) => {
      queryClient.setQueryData(qk.session, data);
      router.replace(returnTo);
    },
  });

  function onSubmit(event: SyntheticEvent) {
    event.preventDefault();
    login.mutate(email);
  }

  const loginError = login.error === null ? null : describeError(login.error);
  let body;
  if (meta.isPending) {
    body = <Skeleton className="h-24 w-full" />;
  } else if (meta.isError) {
    const view = describeError(meta.error);
    body = (
      <ErrorState
        title={view.title}
        message={view.message}
        requestId={view.requestId}
        onRetry={() => {
          void meta.refetch();
        }}
      />
    );
  } else {
    const { githubApp, devLogin } = meta.data.features;
    body = (
      <div className="flex flex-col gap-4">
        {githubApp ? (
          <a href={api.client.githubLoginUrl(returnTo)} className={buttonVariants({ variant: 'secondary' })}>
            Continue with GitHub
          </a>
        ) : null}
        {devLogin ? (
          <section aria-labelledby="dev-login-heading" className="flex flex-col gap-2">
            <h2 id="dev-login-heading" className="text-md font-semibold">
              Dev login
            </h2>
            <form onSubmit={onSubmit} className="flex flex-col gap-3">
              <div className="flex flex-col gap-1">
                <label htmlFor="dev-email">Email</label>
                <Select
                  id="dev-email"
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                  }}
                >
                  {DEV_USERS.map((user) => (
                    <option key={user} value={user}>
                      {user}
                    </option>
                  ))}
                </Select>
              </div>
              {loginError === null ? null : (
                <Banner variant="danger" title={loginError.title}>
                  <p>{loginError.message}</p>
                  {loginError.requestId === null ? null : (
                    <p className="text-sm text-text-muted">
                      Request ID: <code className="font-mono">{loginError.requestId}</code>
                    </p>
                  )}
                </Banner>
              )}
              <Button type="submit" disabled={login.isPending}>
                {login.isPending ? 'Signing in…' : 'Sign in'}
              </Button>
            </form>
          </section>
        ) : null}
        {!githubApp && !devLogin ? (
          <Banner variant="warning" title="No sign-in method is enabled">
            <p>Ask the administrator to enable GitHub sign-in.</p>
          </Banner>
        ) : null}
      </div>
    );
  }

  return (
    <main id="main-content" tabIndex={-1} className="mx-auto flex min-h-screen max-w-md items-center p-4">
      <div className="flex w-full flex-col gap-4 rounded-md border border-border bg-surface p-6">
        <h1 className="text-xl font-semibold">Sign in to CloudForge</h1>
        {errorParam === null ? null : (
          <Banner variant="danger">
            <p>Sign-in failed: {ERROR_REASONS[errorParam] ?? 'an unknown error occurred'}. Try again.</p>
          </Banner>
        )}
        {body}
      </div>
    </main>
  );
}

export default function SignInPage() {
  return (
    <Suspense fallback={null}>
      <SignInContent />
    </Suspense>
  );
}
