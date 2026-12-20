'use client';

import { useEffect, useRef, useState } from 'react';
import { useAnnounce } from '../shell/live-region';
import { Timestamp, relativeTime } from '../ui/timestamp';

const WARN_BEFORE_MS = 15 * 60_000;
const TICK_MS = 30_000;

/** "in 3 hours" for a live environment, "Expired" once past, and "—" for a deleted one. */
export function ExpiryCountdown({
  expiresAt,
  status,
  announce = false,
}: {
  expiresAt: string;
  status?: string;
  /** Say once, in the live region, that fewer than 15 minutes remain. Only the page's main countdown sets it. */
  announce?: boolean;
}) {
  const say = useAnnounce();
  const [now, setNow] = useState(() => new Date());
  const said = useRef(false);
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(new Date());
    }, TICK_MS);
    return () => {
      clearInterval(timer);
    };
  }, []);
  const remaining = Date.parse(expiresAt) - now.getTime();
  useEffect(() => {
    if (!announce || said.current || remaining <= 0 || remaining >= WARN_BEFORE_MS) return;
    said.current = true;
    say(`Expires ${relativeTime(new Date(expiresAt), new Date())}.`);
  }, [announce, remaining, expiresAt, say]);
  if (status === 'deleted') return <span className="text-text-muted">—</span>;
  if (remaining <= 0) return <span className="text-danger">Expired</span>;
  return <Timestamp value={expiresAt} now={now} />;
}
