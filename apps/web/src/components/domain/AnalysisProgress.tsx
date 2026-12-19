'use client';

import { TERMINAL_OPERATION_STATUSES } from '@cloudforge/contracts';
import type { OperationStatus } from '@cloudforge/contracts';
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useEffect, useRef } from 'react';
import { useApi } from '../../lib/api';
import { describeError } from '../../lib/errors';
import { useOrg } from '../../lib/org-context';
import { qk } from '../../lib/query-keys';
import { Banner } from '../ui/banner';
import { Button } from '../ui/button';
import { StatusBadge } from './StatusBadge';

const POLL_MS = 2000;

const isTerminal = (status: OperationStatus): boolean =>
  (TERMINAL_OPERATION_STATUSES as readonly string[]).includes(status);

/**
 * The state of an analysis that was requested (the 202 answer says "requested", never "done"). It polls the
 * operation every 2 seconds until it reaches a terminal status; polling stops on its own and when the component
 * unmounts. This is replaced by the event stream in CF-060.
 */
export function AnalysisProgress({
  operationId,
  analysisId,
  projectId,
  onSucceeded,
}: {
  operationId: string;
  analysisId: string;
  projectId: string;
  /** Called once when the operation succeeded. */
  onSucceeded?: () => void;
}) {
  const org = useOrg();
  const api = useApi();
  const query = useQuery({
    queryKey: qk.operation(org.orgId, operationId),
    queryFn: () => api.client.getOperation(org.orgId, operationId),
    refetchInterval: (q) => (q.state.data !== undefined && isTerminal(q.state.data.status) ? false : POLL_MS),
  });
  const status = query.data?.status;
  const notified = useRef(false);
  useEffect(() => {
    if (status === 'succeeded' && !notified.current) {
      notified.current = true;
      onSucceeded?.();
    }
  }, [status, onSucceeded]);

  if (query.data === undefined) {
    if (query.error !== null) {
      const view = describeError(query.error);
      return (
        <Banner variant="danger" title={view.title}>
          <p>{view.message}</p>
          <Button
            variant="secondary"
            size="sm"
            className="mt-2"
            onClick={() => {
              void query.refetch();
            }}
          >
            Retry
          </Button>
        </Banner>
      );
    }
    return (
      <p role="status" className="text-text-muted">
        Analysis requested. Waiting for the operation to start…
      </p>
    );
  }

  const operation = query.data;
  const base = `/o/${org.slug}`;
  if (operation.status === 'failed' || operation.status === 'outcome_unknown') {
    return (
      <Banner variant="danger" title="The analysis did not finish">
        <p>
          Status: <StatusBadge kind="operation" status={operation.status} />
        </p>
        {operation.failure === null ? null : (
          <p>
            <code className="font-mono">{operation.failure.code}</code> ({operation.failure.class}):{' '}
            {operation.failure.message}
          </p>
        )}
        <p className="mt-1 flex flex-wrap gap-3">
          <Link className="underline" href={`${base}/operations/${operationId}`}>
            View the operation
          </Link>
          <Link className="underline" href={`${base}/projects/${projectId}/analyses/${analysisId}`}>
            View the analysis
          </Link>
        </p>
      </Banner>
    );
  }
  return (
    <div role="status" className="flex flex-wrap items-center gap-2">
      <span>{operation.status === 'succeeded' ? 'Analysis finished.' : 'Analysis requested.'}</span>
      <StatusBadge kind="operation" status={operation.status} />
      {operation.phase === null || isTerminal(operation.status) ? null : (
        <span className="text-text-muted">Step: {operation.phase}</span>
      )}
    </div>
  );
}
