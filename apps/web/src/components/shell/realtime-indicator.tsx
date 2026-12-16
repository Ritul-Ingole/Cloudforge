import { RefreshCw } from 'lucide-react';

/** Placeholder until server-sent events arrive (CF-060): always reports polling. */
export function RealtimeIndicator() {
  return (
    <span
      className="inline-flex items-center gap-1 text-sm text-text-muted"
      title="Updates are fetched periodically"
    >
      <RefreshCw aria-hidden="true" className="size-3.5" />
      <span>
        <span className="sr-only">Realtime updates: </span>Polling
      </span>
    </span>
  );
}
