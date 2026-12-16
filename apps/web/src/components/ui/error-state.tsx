import { CircleAlert } from 'lucide-react';
import { Button } from './button';
import { CopyButton } from './copy-button';

/** Full-section error with an optional Retry and the request ID (copyable) when the API sent one. */
export function ErrorState({
  title,
  message,
  requestId,
  onRetry,
}: {
  title: string;
  message: string;
  requestId?: string | null;
  onRetry?: () => void;
}) {
  return (
    <div role="alert" className="flex flex-col items-center gap-2 px-4 py-8 text-center">
      <CircleAlert aria-hidden="true" className="size-6 text-danger" />
      <p className="text-md font-semibold">{title}</p>
      <p className="max-w-prose text-text-muted">{message}</p>
      {requestId === undefined || requestId === null ? null : (
        <p className="flex items-center gap-1 text-sm text-text-muted">
          Request ID: <code className="font-mono">{requestId}</code>
          <CopyButton value={requestId} label="Copy request ID" />
        </p>
      )}
      {onRetry === undefined ? null : (
        <Button variant="secondary" onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  );
}
