'use client';

import { createOrgEventSource } from '@cloudforge/api-client';
import type { EventSourceConstructor, RealtimeState } from '@cloudforge/api-client';
import type { EventEnvelope } from '@cloudforge/contracts';
import { useQueryClient } from '@tanstack/react-query';
import type { QueryKey } from '@tanstack/react-query';
import { createContext, useContext, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { defaultApiUrl } from './api';
import { useOrg } from './org-context';
import { qk } from './query-keys';

/** While the stream is down the active queries of the organization are refetched this often (FRONTEND section 4). */
export const POLL_MS = 5000;

const text = (data: unknown, key: string): string | null => {
  if (typeof data !== 'object' || data === null) return null;
  const value = (data as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : null;
};

/**
 * The cached queries an event makes stale (FRONTEND.md section 4). Only identifiers are read from the event, to
 * know which keys to refetch: the data itself always comes from the API, so a late, repeated or out-of-order
 * event cannot show a wrong state.
 */
export function invalidationKeys(
  orgId: string,
  event: Pick<EventEnvelope, 'type' | 'subject' | 'environmentId' | 'data'>,
): QueryKey[] {
  const keys: QueryKey[] = [];
  const envId = event.environmentId;
  const [prefix] = event.type.split('.');
  // `qk.operations(org, filters)` and `qk.environments(org, filters)` start with these prefixes.
  const environmentsList: QueryKey = ['org', orgId, 'environments'];
  const operationsList: QueryKey = ['org', orgId, 'operations'];
  const overview: QueryKey = [...qk.projects(orgId), 'overview'];
  switch (prefix) {
    case 'environment':
      keys.push(qk.environment(orgId, event.subject.id), environmentsList, operationsList, overview);
      break;
    case 'plan':
    case 'approval': {
      const planId = prefix === 'plan' ? event.subject.id : text(event.data, 'planId');
      if (planId !== null) keys.push(qk.plan(orgId, planId));
      if (envId !== null) keys.push(qk.plans(orgId, envId), qk.environment(orgId, envId));
      break;
    }
    case 'operation':
      keys.push(qk.operation(orgId, event.subject.id), operationsList);
      if (envId !== null) keys.push(qk.environment(orgId, envId));
      break;
    case 'analysis': {
      const projectId = text(event.data, 'projectId');
      keys.push(qk.analysis(orgId, event.subject.id), qk.projects(orgId));
      if (projectId !== null) keys.push(qk.project(orgId, projectId), qk.analyses(orgId, projectId));
      break;
    }
    case 'repository':
      keys.push(qk.repositories(orgId), qk.projects(orgId));
      break;
    default:
      break;
  }
  return keys;
}

const RealtimeContext = createContext<RealtimeState>('polling');

/**
 * The state of the organization's event stream: `live`, `reconnecting` or `polling`. Outside a provider it is
 * `polling`, so a screen that refetches while the stream is not live also works without one.
 */
export function useOrgEvents(): RealtimeState {
  return useContext(RealtimeContext);
}

/**
 * One event stream per browser tab and organization (the server limits streams per user). It closes when the
 * organization changes and when the tree unmounts. Events invalidate queries; when the stream returns after a
 * gap, or the server says "resync", every query of the organization is invalidated. While polling, the active
 * queries of the organization are refetched every 5 s.
 */
export function RealtimeProvider({
  children,
  baseUrl,
  EventSourceImpl,
}: {
  children: ReactNode;
  baseUrl?: string;
  EventSourceImpl?: EventSourceConstructor;
}) {
  const org = useOrg();
  const queryClient = useQueryClient();
  const [state, setState] = useState<RealtimeState>('reconnecting');
  const orgId = org.orgId;
  const url = baseUrl ?? defaultApiUrl();

  useEffect(() => {
    const source = createOrgEventSource({
      baseUrl: url,
      orgId,
      ...(EventSourceImpl === undefined ? {} : { EventSourceImpl }),
      onState: setState,
      onEvent: (event) => {
        for (const queryKey of invalidationKeys(orgId, event)) {
          void queryClient.invalidateQueries({ queryKey });
        }
      },
      onResync: () => {
        void queryClient.invalidateQueries({ queryKey: ['org', orgId] });
      },
    });
    return () => {
      source.close();
    };
  }, [orgId, url, EventSourceImpl, queryClient]);

  useEffect(() => {
    if (state !== 'polling') return;
    const timer = setInterval(() => {
      void queryClient.invalidateQueries({ queryKey: ['org', orgId], refetchType: 'active' });
    }, POLL_MS);
    return () => {
      clearInterval(timer);
    };
  }, [state, orgId, queryClient]);

  return <RealtimeContext.Provider value={state}>{children}</RealtimeContext.Provider>;
}
