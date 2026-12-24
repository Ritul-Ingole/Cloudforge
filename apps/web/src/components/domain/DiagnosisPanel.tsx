'use client';

import { ApiError } from '@cloudforge/api-client';
import type { AiDiagnosisDto } from '@cloudforge/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useApi } from '../../lib/api';
import { describeError } from '../../lib/errors';
import { useOrg } from '../../lib/org-context';
import { qk } from '../../lib/query-keys';
import { MutationError, QueryBoundary } from '../settings/SectionState';
import { Banner } from '../ui/banner';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Timestamp } from '../ui/timestamp';

const CHIP =
  'inline-flex items-center rounded-md border border-border bg-surface-2 px-1.5 py-0.5 font-mono text-xs';
const LIKELIHOOD = {
  high: 'Likelihood: high',
  medium: 'Likelihood: medium',
  low: 'Likelihood: low',
} as const;
const ACTION_KIND = {
  edit_spec: 'Edit the spec',
  check_logs: 'Check the logs',
  create_new_plan: 'Create a new plan',
  retry: 'Retry',
  contact_admin: 'Contact an administrator',
  other: 'Other',
} as const;

const diagnosesKey = (orgId: string, operationId: string) =>
  [...qk.org(orgId), 'operation', operationId, 'diagnoses'] as const;

function isCode(error: unknown, code: string): boolean {
  return error instanceof ApiError && error.code === code;
}

function retryText(error: unknown): string | null {
  if (!(error instanceof ApiError)) return null;
  for (const detail of error.details) {
    const seconds = (detail as { meta?: { retryAfterSeconds?: unknown } }).meta?.retryAfterSeconds;
    if (typeof seconds !== 'number') continue;
    if (seconds < 90) return `about ${String(seconds)} seconds`;
    if (seconds < 7200) return `about ${String(Math.ceil(seconds / 60))} minutes`;
    return `about ${String(Math.ceil(seconds / 3600))} hours`;
  }
  return null;
}

/**
 * One evidence ID of a diagnosis. `L118` is a button that moves the log viewer to that line; `F:<field>` names a field
 * of the input and is plain text.
 */
function EvidenceChip({ id, onGo }: { id: string; onGo: (seq: number) => void }) {
  const match = /^L(\d+)$/.exec(id);
  if (match?.[1] === undefined) return <span className={CHIP}>{id}</span>;
  const seq = Number(match[1]);
  return (
    <button
      type="button"
      className={`${CHIP} underline`}
      aria-label={`Go to log line ${id}`}
      onClick={() => {
        onGo(seq);
      }}
    >
      {id}
    </button>
  );
}

function Chips({ ids, onGo }: { ids: string[]; onGo: (seq: number) => void }) {
  return (
    <span className="flex flex-wrap items-center gap-1">
      {ids.map((id) => (
        <EvidenceChip key={id} id={id} onGo={onGo} />
      ))}
    </span>
  );
}

/** One diagnosis. Everything the model wrote is shown as text: no Markdown, no HTML, no automatic link. */
function DiagnosisItem({ diagnosis, onGo }: { diagnosis: AiDiagnosisDto; onGo: (seq: number) => void }) {
  const { report } = diagnosis;
  return (
    <li className="flex flex-col gap-3 rounded-md border border-border p-3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="warning">{diagnosis.disclaimer}</Badge>
        <span className="text-sm text-text-muted">
          {diagnosis.provider}
          {diagnosis.modelId === null ? '' : ` · ${diagnosis.modelId}`} ·{' '}
          <Timestamp value={diagnosis.createdAt} />
        </span>
      </div>
      <p>{report.summary}</p>

      {report.knownFacts.length === 0 ? null : (
        <section aria-label="Known facts" className="flex flex-col gap-1">
          <h4 className="font-semibold">Known facts</h4>
          <ul className="flex flex-col gap-1">
            {report.knownFacts.map((fact, index) => (
              <li key={`${String(index)}-${fact.text}`} className="flex flex-wrap items-center gap-2">
                <span>{fact.text}</span>
                <Chips ids={fact.evidence} onGo={onGo} />
              </li>
            ))}
          </ul>
        </section>
      )}

      <section aria-label="Hypotheses" className="flex flex-col gap-2">
        {report.hypotheses.length === 0 ? (
          <p className="text-text-muted">No evidence-backed hypotheses</p>
        ) : (
          report.hypotheses.map((h, index) => (
            <article key={`${String(index)}-${h.title}`} className="flex flex-col gap-1">
              <h4 className="font-semibold">
                <Badge variant="info">Possible cause</Badge> <span>{h.title}</span>
              </h4>
              <p className="text-sm text-text-muted">{LIKELIHOOD[h.likelihood]}</p>
              <p>{h.explanation}</p>
              <Chips ids={h.evidence} onGo={onGo} />
              {h.suggestedChecks.length === 0 ? null : (
                <ul className="list-disc pl-5">
                  {h.suggestedChecks.map((check, i) => (
                    <li key={`${String(i)}-${check}`}>{check}</li>
                  ))}
                </ul>
              )}
            </article>
          ))
        )}
      </section>

      {report.suggestedActions.length === 0 ? null : (
        <section aria-label="Suggested actions" className="flex flex-col gap-1">
          <h4 className="font-semibold">Suggested actions (advice for a person; nothing was done)</h4>
          <ul className="list-disc pl-5">
            {report.suggestedActions.map((action, index) => (
              <li key={`${String(index)}-${action.description}`}>
                <span className="font-semibold">{ACTION_KIND[action.kind]}</span>: {action.description}
              </li>
            ))}
          </ul>
        </section>
      )}
    </li>
  );
}

function DiagnoseError({ error }: { error: unknown }) {
  if (isCode(error, 'AI_BUDGET_EXCEEDED')) {
    const retry = retryText(error);
    return (
      <Banner variant="warning" title="The AI budget is used up">
        <p>{retry === null ? 'Try again later.' : `You can try again in ${retry}.`}</p>
      </Banner>
    );
  }
  if (isCode(error, 'AI_OUTPUT_INVALID')) {
    const view = describeError(error);
    return (
      <Banner variant="danger" title="The model did not give a usable diagnosis">
        <p>
          The answer was invalid, even after one repair. The operation log above is still the source of truth.
        </p>
        {view.requestId === null ? null : (
          <p className="text-sm text-text-muted">
            Request ID: <code className="font-mono">{view.requestId}</code>
          </p>
        )}
      </Banner>
    );
  }
  if (isCode(error, 'AI_PROVIDER_UNAVAILABLE')) {
    const retry = retryText(error);
    return (
      <Banner variant="danger" title="The AI provider is not available">
        <p>{retry === null ? 'Try again later.' : `Try again in ${retry}.`}</p>
      </Banner>
    );
  }
  if (isCode(error, 'CONFLICT')) {
    return (
      <Banner variant="warning" title="This operation cannot be diagnosed">
        <p>Only a failed operation, or one with an unknown outcome, can be diagnosed.</p>
      </Banner>
    );
  }
  return <MutationError error={error} />;
}

/**
 * The AI diagnoses of an operation (S-15). Advisory only: it lists the stored diagnoses, newest first, and asks for a
 * new one. Nothing here changes the operation or the environment. It is hidden when the organization has AI turned off.
 */
export function DiagnosisPanel({ operationId, canDiagnose }: { operationId: string; canDiagnose: boolean }) {
  const org = useOrg();
  const api = useApi();
  const queryClient = useQueryClient();
  const [note, setNote] = useState('');
  const abortRef = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      abortRef.current?.abort();
    },
    [],
  );

  const list = useQuery({
    queryKey: diagnosesKey(org.orgId, operationId),
    queryFn: ({ signal }) => api.client.listDiagnoses(org.orgId, operationId, signal),
    retry: false,
  });
  const diagnose = useMutation({
    mutationFn: () => {
      const controller = new AbortController();
      abortRef.current = controller;
      return api.client.createDiagnosis(org.orgId, operationId, controller.signal);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: diagnosesKey(org.orgId, operationId) });
    },
  });

  function goToLine(seq: number): void {
    const line = document.getElementById(`log-line-${String(seq)}`);
    if (line === null) {
      setNote(
        `Line L${String(seq)} is not shown. Change the attempt or the level filter of the log, then try again.`,
      );
      return;
    }
    setNote('');
    line.scrollIntoView({ block: 'center', behavior: 'auto' });
    line.focus({ preventScroll: true });
  }

  // An organization that turned AI off gets no panel and no error banner.
  if (isCode(list.error, 'AI_DISABLED') || isCode(diagnose.error, 'AI_DISABLED')) return null;
  const items = list.data ?? [];
  if (!canDiagnose && list.data !== undefined && items.length === 0) return null;

  return (
    <section aria-labelledby="diagnoses-heading" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <h2 id="diagnoses-heading" className="text-lg font-semibold">
          AI diagnosis
        </h2>
        {canDiagnose ? (
          <Button
            variant="secondary"
            disabled={diagnose.isPending}
            onClick={() => {
              if (!diagnose.isPending) diagnose.mutate();
            }}
          >
            {diagnose.isPending ? 'Diagnosing…' : 'Diagnose with AI'}
          </Button>
        ) : null}
        <p role="status" className="text-sm text-text-muted">
          {diagnose.isPending ? 'Asking the AI for a diagnosis…' : ''}
        </p>
      </div>
      <DiagnoseError error={diagnose.error} />
      <p role="status" className="text-sm text-text-muted">
        {note}
      </p>
      <QueryBoundary query={list}>
        {(data) =>
          data.length === 0 ? (
            <p className="text-text-muted">No diagnosis has been requested for this operation.</p>
          ) : (
            <ul className="flex flex-col gap-3">
              {data.map((diagnosis) => (
                <DiagnosisItem key={diagnosis.id} diagnosis={diagnosis} onGo={goToLine} />
              ))}
            </ul>
          )
        }
      </QueryBoundary>
    </section>
  );
}
