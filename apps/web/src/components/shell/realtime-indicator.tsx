'use client';

import { Radio, RefreshCw } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { RealtimeState } from '@cloudforge/api-client';
import { useOrgEvents } from '../../lib/use-org-events';

const VIEW: Record<RealtimeState, { label: string; hint: string; Icon: LucideIcon; spin: boolean }> = {
  live: { label: 'Live', hint: 'Updates arrive as they happen', Icon: Radio, spin: false },
  reconnecting: {
    label: 'Reconnecting…',
    hint: 'Trying to reconnect to live updates',
    Icon: RefreshCw,
    spin: true,
  },
  polling: { label: 'Polling', hint: 'Updates are fetched every few seconds', Icon: RefreshCw, spin: false },
};

/** Live, Reconnecting… or Polling: icon and text, never color alone. The only realtime indicator of the app. */
export function RealtimeIndicator() {
  const state = useOrgEvents();
  const { label, hint, Icon, spin } = VIEW[state];
  return (
    <span className="inline-flex items-center gap-1 text-sm text-text-muted" title={hint} data-state={state}>
      <Icon aria-hidden="true" className={`size-3.5 ${spin ? 'motion-safe:animate-spin' : ''}`} />
      <span>
        <span className="sr-only">Realtime updates: </span>
        {label}
      </span>
    </span>
  );
}
