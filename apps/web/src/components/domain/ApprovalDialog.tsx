'use client';

import { ApiError } from '@cloudforge/api-client';
import type { ApprovePlanResponse, PlanDto, TargetKind } from '@cloudforge/contracts';
import { useMutation } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useApi } from '../../lib/api';
import { describeError } from '../../lib/errors';
import { useOrg } from '../../lib/org-context';
import { ceilingProblem, formatUsd } from '../../lib/plan-document';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/Checkbox';
import { Dialog, DialogContent } from '../ui/dialog';
import { Input } from '../ui/input';
import { Select } from '../ui/select';
import { Textarea } from '../ui/Textarea';
import { CostBadge } from './CostBadge';

const EXPIRY_OPTIONS = [
  { minutes: 15, label: '15 minutes' },
  { minutes: 60, label: '1 hour' },
  { minutes: 240, label: '4 hours' },
  { minutes: 1440, label: '24 hours' },
] as const;

const KIND_LABEL: Record<TargetKind, string> = {
  aws: 'AWS',
  local_docker: 'Local Docker',
  simulated: 'Simulated',
};

export const APPROVE_LABEL = 'Approve';
export const APPROVE_AWS_LABEL = 'Approve AWS changes';

/**
 * Turns a refused approval into text for the dialog. The server decides: these are its refusals, shown inline.
 * `reload` is true when the plan on screen is out of date (EXECUTION_PLAN_MISMATCH).
 */
export function approvalError(error: unknown): { message: string; reload: boolean } {
  if (!(error instanceof ApiError)) return { message: describeError(error).message, reload: false };
  const detail = error.details.map((d) => (d as { code?: unknown }).code).find((c) => typeof c === 'string');
  switch (error.code) {
    case 'EXECUTION_PLAN_MISMATCH':
      return {
        message:
          'The execution plan changed after you opened this page. Reload the plan and review it again.',
        reload: true,
      };
    case 'PLAN_NOT_READY':
      return {
        message:
          'The plan is not ready to approve. It may have expired, been replaced by a newer plan, or the organization policy changed.',
        reload: false,
      };
    case 'SELF_APPROVAL_FORBIDDEN':
      return {
        message: 'This organization requires a different person to approve. You created this plan.',
        reload: false,
      };
    case 'FORBIDDEN':
      return { message: "You don't have permission to approve this plan.", reload: false };
    case 'ENVIRONMENT_BUSY':
      return {
        message: 'The environment is busy with another operation. Approve again when it has finished.',
        reload: false,
      };
    case 'POLICY_DENIED':
      if (detail === 'approval.unknown_cost_not_allowed') {
        return { message: 'Policy does not allow approving a plan whose cost is unknown.', reload: false };
      }
      if (detail === 'approval.ceiling_below_estimate') {
        return { message: 'The cost ceiling is below the estimated cost of the plan.', reload: false };
      }
      return { message: error.message, reload: false };
    default:
      return { message: describeError(error).message, reload: false };
  }
}

function counts(summary: Record<string, unknown> | undefined): { label: string; value: string }[] {
  const raw = summary?.counts;
  const record = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  return (['create', 'update', 'replace', 'delete'] as const).map((key) => ({
    label: key,
    value: typeof record[key] === 'number' ? String(record[key]) : '?',
  }));
}

function Body({
  plan,
  targetKind,
  accountId,
  onClose,
  onReload,
  onApproved,
}: {
  plan: PlanDto;
  targetKind: TargetKind;
  accountId: string | null;
  onClose: () => void;
  onReload: () => void;
  onApproved: (result: ApprovePlanResponse) => void;
}) {
  const org = useOrg();
  const api = useApi();
  const uid = useId();
  const errorRef = useRef<HTMLDivElement>(null);
  const executionPlan = plan.executionPlan;
  const { status, hourlyUsd } = plan.cost;
  const unknownCost = status === 'partial' || status === 'unknown';
  const provisional = status === 'provisional';
  const estimate = unknownCost ? null : hourlyUsd;
  const [ceiling, setCeiling] = useState(hourlyUsd ?? '0');
  const [ackUnknown, setAckUnknown] = useState(false);
  const [ackProvisional, setAckProvisional] = useState(false);
  const [minutes, setMinutes] = useState(60);
  const [apply, setApply] = useState(true);
  const [comment, setComment] = useState('');
  const [touched, setTouched] = useState(false);

  const approve = useMutation({
    mutationFn: () =>
      api.client.approvePlan(org.orgId, plan.id, {
        // The digest of the execution plan on screen: if it changed meanwhile the server refuses.
        executionPlanDigest: executionPlan?.executionPlanDigest ?? '',
        acknowledgedCostUsdPerHour: ceiling,
        ...(unknownCost ? { acknowledgeUnknownCost: ackUnknown } : {}),
        expiresInMinutes: minutes,
        applyImmediately: apply,
        ...(comment.trim() === '' ? {} : { comment: comment.trim() }),
      }),
    onSuccess: onApproved,
  });

  const problem = ceilingProblem(ceiling, estimate);
  const blocked =
    executionPlan === null
      ? 'This plan has no execution plan to approve yet.'
      : problem !== null
        ? problem
        : unknownCost && !ackUnknown
          ? 'Confirm that you accept the unknown cost.'
          : provisional && !ackProvisional
            ? 'Confirm that you understand the cost is provisional.'
            : null;
  const refused = approve.error === null ? null : approvalError(approve.error);
  useEffect(() => {
    if (approve.error !== null) errorRef.current?.focus();
  }, [approve.error]);

  const aws = targetKind === 'aws';
  const submit = () => {
    setTouched(true);
    if (blocked !== null || approve.isPending) return;
    approve.mutate();
  };

  return (
    <div className="mt-3 flex flex-col gap-4">
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
        <dt className="font-medium">Target</dt>
        <dd>
          {KIND_LABEL[targetKind]}
          {aws ? (accountId === null ? ' · account ID unavailable' : ` · account ${accountId}`) : ''}
        </dd>
        <dt className="font-medium">Execution plan</dt>
        <dd className="font-mono text-sm">{executionPlan?.executionPlanDigest.slice(0, 12) ?? 'none'}</dd>
        <dt className="font-medium">Changes</dt>
        <dd>
          {counts(executionPlan?.changeSummary)
            .map((c) => `${c.value} ${c.label}`)
            .join(', ')}
        </dd>
        <dt className="font-medium">Estimated cost</dt>
        <dd>
          <CostBadge cost={plan.cost} />
        </dd>
      </dl>

      <div className="flex flex-col gap-1">
        <label htmlFor={`${uid}-ceiling`} className="font-medium">
          Cost ceiling (USD per hour)
        </label>
        <Input
          id={`${uid}-ceiling`}
          inputMode="decimal"
          value={ceiling}
          aria-invalid={problem !== null}
          aria-describedby={`${uid}-ceiling-help${problem !== null && touched ? ` ${uid}-ceiling-error` : ''}`}
          onChange={(event) => {
            setCeiling(event.target.value.trim());
          }}
          onBlur={() => {
            setTouched(true);
          }}
        />
        <p id={`${uid}-ceiling-help`} className="text-sm text-text-muted">
          {estimate === null
            ? 'The estimate is unknown. The ceiling is the most you accept per hour.'
            : `At least the estimate of ${formatUsd(estimate)} per hour. You can only raise it.`}
        </p>
        {problem !== null && touched ? (
          <p id={`${uid}-ceiling-error`} className="text-sm text-danger">
            {problem}
          </p>
        ) : null}
      </div>

      {unknownCost ? (
        <Checkbox
          label="I accept that the cost of this plan is unknown"
          checked={ackUnknown}
          onCheckedChange={setAckUnknown}
        />
      ) : null}
      {provisional ? (
        <Checkbox
          label="I understand that this cost is provisional (some prices are not verified)"
          checked={ackProvisional}
          onCheckedChange={setAckProvisional}
        />
      ) : null}

      <div className="flex flex-col gap-1">
        <label htmlFor={`${uid}-expiry`} className="font-medium">
          Approval expires after
        </label>
        <Select
          id={`${uid}-expiry`}
          value={String(minutes)}
          onChange={(event) => {
            setMinutes(Number(event.target.value));
          }}
        >
          {EXPIRY_OPTIONS.map((o) => (
            <option key={o.minutes} value={String(o.minutes)}>
              {o.label}
            </option>
          ))}
        </Select>
      </div>

      <div className="flex flex-col gap-1">
        <label htmlFor={`${uid}-comment`} className="font-medium">
          Comment (optional)
        </label>
        <Textarea
          id={`${uid}-comment`}
          maxLength={500}
          value={comment}
          onChange={(event) => {
            setComment(event.target.value);
          }}
        />
      </div>

      <Checkbox label="Apply immediately" checked={apply} onCheckedChange={setApply} />

      {refused === null ? null : (
        <div
          ref={errorRef}
          tabIndex={-1}
          role="alert"
          className="rounded-md border border-danger p-3 text-danger outline-offset-2"
        >
          <p>{refused.message}</p>
          {refused.reload ? (
            <Button variant="secondary" size="sm" className="mt-2" onClick={onReload}>
              Reload plan
            </Button>
          ) : null}
        </div>
      )}

      <div className="flex flex-col items-end gap-1">
        {touched && blocked !== null && problem === null ? (
          <span id={`${uid}-blocked`} className="text-sm text-text-muted">
            {blocked}
          </span>
        ) : null}
        <div className="flex gap-2">
          <Button variant="secondary" onClick={onClose} disabled={approve.isPending}>
            Cancel
          </Button>
          <Button
            disabled={approve.isPending || executionPlan === null}
            aria-describedby={touched && blocked !== null && problem === null ? `${uid}-blocked` : undefined}
            onClick={submit}
          >
            {approve.isPending ? 'Approving…' : aws ? APPROVE_AWS_LABEL : APPROVE_LABEL}
          </Button>
        </div>
      </div>
    </div>
  );
}

/**
 * The approval dialog of S-14 (FRONTEND.md section 7). It sends the execution plan digest of the plan on screen,
 * a cost ceiling that can only be raised above the estimate, the unknown-cost acknowledgement when the cost is
 * `partial` or `unknown`, and an expiry. Refusals from the server are shown inline. Nothing is optimistic: the
 * page learns the result from the response.
 */
export function ApprovalDialog({
  plan,
  targetKind,
  accountId,
  open,
  onOpenChange,
  onReload,
  onApproved,
}: {
  plan: PlanDto;
  targetKind: TargetKind;
  /** The AWS account ID of the target, or null when it could not be read. */
  accountId: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onReload: () => void;
  onApproved: (result: ApprovePlanResponse) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open ? (
        <DialogContent
          title={targetKind === 'aws' ? 'Approve AWS changes' : 'Approve plan'}
          description="Review the cost and the changes, then approve this plan."
          className="max-h-[90vh] max-w-xl overflow-y-auto"
        >
          <Body
            plan={plan}
            targetKind={targetKind}
            accountId={accountId}
            onClose={() => {
              onOpenChange(false);
            }}
            onReload={onReload}
            onApproved={onApproved}
          />
        </DialogContent>
      ) : null}
    </Dialog>
  );
}
