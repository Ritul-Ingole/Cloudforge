'use client';

import { useEffect, useState } from 'react';
import { useAnnounce } from '../shell/live-region';
import { statusLabel } from './StatusBadge';

const FAILURES = new Set(['failed', 'needs_intervention']);

/**
 * Says "Environment <name> is <Status>" in the page's polite live region when the status of the displayed
 * environment changes. The status comes from refetched data, never from an event payload, and the first
 * value (the page just loaded) is not announced. A change to a failure state is also an `alert`.
 */
export function LiveAnnouncer({ name, status }: { name: string; status: string }) {
  const announce = useAnnounce();
  const [seen, setSeen] = useState({ status, changed: false });
  if (seen.status !== status) setSeen({ status, changed: true });
  useEffect(() => {
    if (seen.changed) announce(`Environment ${name} is ${statusLabel('environment', seen.status)}`);
    // `seen` is a new object only when the status changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seen]);
  return seen.changed && FAILURES.has(status) ? (
    <p role="alert" className="sr-only">
      Environment {name} is {statusLabel('environment', status)}
    </p>
  ) : null;
}
