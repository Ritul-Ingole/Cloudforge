'use client';

import type { OperationDto } from '@cloudforge/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { DiagnosisPanel } from '../../../../../components/domain/DiagnosisPanel';
import { LogViewer } from '../../../../../components/domain/LogViewer';
import {
  NOT_INTERRUPTIBLE,
  OperationTimeline,
  cancelState,
  canRetryOperation,
} from '../../../../../components/domain/OperationTimeline';
import { StatusBadge, deriveLabel } from '../../../../../components/domain/StatusBadge';
import {
  ForbiddenState,
  MutationError,
  QueryBoundary,
} from '../../../../../components/settings/SectionState';
import { Banner } from '../../../../../components/ui/banner';
import { Button } from '../../../../../components/ui/button';
import { KeyValueList } from '../../../../../components/ui/KeyValueList';
import { Timestamp } from '../../../../../components/ui/timestamp';
import { Tooltip } from '../../../../../components/ui/tooltip';
import { useApi } from '../../../../../lib/api';
import { roleCan, useOrg } from '../../../../../lib/org-context';
import { qk } from '../../../../../lib/query-keys';

const CLASS_LABEL = {
  retryable: 'Retryable',
  non_retryable: 'Not retryable',
  uncertain: 'Uncertain',
} as const;

function Detail({ operation }: { operation: OperationDto }) {
  const org = useOrg();
  const api = useApi();
  const queryClient = useQueryClient();
  const [retried, setRetried] = useState<OperationDto | null>(null);
  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: qk.operation(org.orgId, operation.id) });
  };
  const cancel = useMutation({
    mutationFn: () => api.client.cancelOperation(org.orgId, operation.id),
    onSuccess: refresh,
  });
  const retry = useMutation({
    mutationFn: () => api.client.retryOperation(org.orgId, operation.id),
    onSuccess: async (result) => {
      setRetried(result.operation);
      await refresh();
    },
  });

  // The diagnosis panel needs a provider; with AI disabled for the deployment it is not shown and not requested.
  const meta = useQuery({ queryKey: qk.meta, queryFn: () => api.client.getMeta() });
  const aiOn = meta.data !== undefined && meta.data.features.aiProvider !== 'disabled';

  const cancelling = cancelState(operation);
  const showCancel = roleCan(org.role, 'operations.cancel') && cancelling !== 'hidden';
  const showRetry = roleCan(org.role, 'operations.retry') && canRetryOperation(operation);

  const links: { label: string; value: ReactNode }[] = [];
  if (operation.environmentId !== null) {
    links.push({
      label: 'Environment',
      value: (
        <Link className="underline" href={`/o/${org.slug}/environments/${operation.environmentId}`}>
          Open the environment
        </Link>
      ),
    });
    if (operation.planId !== null) {
      links.push({
        label: 'Plan',
        value: (
          <Link
            className="underline"
            href={`/o/${org.slug}/environments/${operation.environmentId}/plans/${operation.planId}`}
          >
            Open the plan
          </Link>
        ),
      });
    }
  }
  if (operation.projectId !== null && operation.analysisId !== null) {
    links.push({
      label: 'Analysis',
      value: (
        <Link
          className="underline"
          href={`/o/${org.slug}/projects/${operation.projectId}/analyses/${operation.analysisId}`}
        >
          Open the analysis
        </Link>
      ),
    });
  }

  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-semibold">{deriveLabel(operation.type)} operation</h1>
            <StatusBadge kind="operation" status={operation.status} />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {showCancel ? (
              cancelling === 'enabled' ? (
                <Button
                  variant="secondary"
                  disabled={cancel.isPending}
                  onClick={() => {
                    if (!cancel.isPending) cancel.mutate();
                  }}
                >
                  {cancel.isPending ? 'Cancelling…' : 'Cancel'}
                </Button>
              ) : cancelling === 'requested' ? (
                <Button variant="secondary" disabled>
                  Cancel requested
                </Button>
              ) : (
                <Tooltip content={NOT_INTERRUPTIBLE}>
                  {/* A disabled button gets no focus, so the focusable wrapper carries the explanation. */}
                  <span tabIndex={0} aria-label={`Cancel is disabled. ${NOT_INTERRUPTIBLE}`}>
                    <Button variant="secondary" disabled aria-hidden="true" tabIndex={-1}>
                      Cancel
                    </Button>
                  </span>
                </Tooltip>
              )
            ) : null}
            {showRetry ? (
              <Button
                disabled={retry.isPending || retried !== null}
                onClick={() => {
                  if (!retry.isPending) retry.mutate();
                }}
              >
                {retry.isPending ? 'Requesting…' : 'Retry'}
              </Button>
            ) : null}
          </div>
        </div>
        <KeyValueList
          items={[
            {
              label: 'Attempt',
              value: `${String(operation.attemptCount)} of ${String(operation.maxAttempts)}`,
            },
            { label: 'Requested by', value: operation.requestedBy.displayName },
            { label: 'Created', value: <Timestamp value={operation.createdAt} /> },
            {
              label: 'Started',
              value: operation.startedAt === null ? 'Not started' : <Timestamp value={operation.startedAt} />,
            },
            {
              label: 'Finished',
              value:
                operation.finishedAt === null ? 'Not finished' : <Timestamp value={operation.finishedAt} />,
            },
            ...(operation.nextAttemptAt === null
              ? []
              : [{ label: 'Next attempt', value: <Timestamp value={operation.nextAttemptAt} /> }]),
            ...(operation.reason === null ? [] : [{ label: 'Reason', value: operation.reason }]),
            ...links,
          ]}
        />
      </header>

      {operation.failure === null && operation.status !== 'outcome_unknown' ? null : (
        <Banner
          variant="danger"
          title={
            operation.status === 'outcome_unknown'
              ? 'The outcome of this operation is unknown'
              : 'This operation failed'
          }
        >
          {operation.failure === null ? (
            <p>
              CloudForge lost track of this operation, so it cannot say what changed. Reconcile the
              environment.
            </p>
          ) : (
            <p>
              <code className="font-mono">{operation.failure.code}</code> ·{' '}
              {CLASS_LABEL[operation.failure.class]} · {operation.failure.message}
            </p>
          )}
        </Banner>
      )}

      <MutationError error={cancel.error ?? retry.error} />
      {retried === null ? null : (
        <p role="status">
          Requested: a new {retried.type} operation was created.{' '}
          <Link className="font-mono underline" href={`/o/${org.slug}/operations/${retried.id}`}>
            {retried.id}
          </Link>{' '}
          The status above changes only when the server reports it.
        </p>
      )}
      {cancel.isSuccess ? (
        <p role="status">
          Requested: cancellation was requested. The operation stops at the next safe point.
        </p>
      ) : null}

      <section aria-labelledby="phases-heading" className="flex flex-col gap-2">
        <h2 id="phases-heading" className="text-lg font-semibold">
          Phases
        </h2>
        <OperationTimeline operation={operation} />
      </section>

      {aiOn ? (
        <DiagnosisPanel
          operationId={operation.id}
          canDiagnose={
            roleCan(org.role, 'ai.use') &&
            (operation.status === 'failed' || operation.status === 'outcome_unknown')
          }
        />
      ) : null}

      <LogViewer operation={operation} />
    </div>
  );
}

/** S-15. Status is the server's: Cancel and Retry only mirror its rules, and its refusals are shown inline. */
export default function OperationDetailPage() {
  const org = useOrg();
  const api = useApi();
  const params = useParams<{ operationId: string }>();
  const canRead = roleCan(org.role, 'operations.read');
  const operation = useQuery({
    queryKey: qk.operation(org.orgId, params.operationId),
    queryFn: () => api.client.getOperation(org.orgId, params.operationId),
    enabled: canRead,
  });
  if (!canRead) return <ForbiddenState />;
  return (
    <div className="flex flex-col gap-4">
      <QueryBoundary query={operation}>{(data) => <Detail operation={data} />}</QueryBoundary>
    </div>
  );
}
