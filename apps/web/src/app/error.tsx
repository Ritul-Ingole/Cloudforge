'use client';

import { ErrorState } from '../components/ui/error-state';
import { describeError } from '../lib/errors';

/** Last-resort error page. Shows the API request ID when the error carries one. */
export default function ErrorPage({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const view = describeError(error);
  return (
    <main id="main-content" tabIndex={-1}>
      <ErrorState
        title={view.kind === 'unknown' ? 'Something went wrong' : view.title}
        message={view.kind === 'unknown' ? 'An unexpected error occurred. You can try again.' : view.message}
        requestId={view.requestId ?? error.digest ?? null}
        onRetry={reset}
      />
    </main>
  );
}
