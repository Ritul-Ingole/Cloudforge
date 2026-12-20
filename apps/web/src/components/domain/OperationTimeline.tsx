'use client';

import { OPERATION_PHASES, UNSAFE_PHASES } from '@cloudforge/contracts';
import type { OperationDto } from '@cloudforge/contracts';
import { Check, CircleAlert, CircleDashed, Loader2, Ban, CircleHelp } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { deriveLabel } from './StatusBadge';

type PhaseState = 'done' | 'current' | 'pending' | 'failed' | 'cancelled' | 'unknown';

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'outcome_unknown']);

/** The state of every phase of an operation, from its type, status and current phase. Pure. */
export function phaseStates(
  operation: Pick<OperationDto, 'type' | 'status' | 'phase'>,
): { phase: string; state: PhaseState }[] {
  const phases = OPERATION_PHASES[operation.type];
  const current = operation.phase === null ? -1 : phases.indexOf(operation.phase);
  return phases.map((phase, index) => {
    if (operation.status === 'succeeded') return { phase, state: 'done' };
    if (operation.status === 'queued') return { phase, state: 'pending' };
    if (current === -1) return { phase, state: 'pending' };
    if (index < current) return { phase, state: 'done' };
    if (index > current) return { phase, state: 'pending' };
    if (operation.status === 'failed') return { phase, state: 'failed' };
    if (operation.status === 'cancelled') return { phase, state: 'cancelled' };
    if (operation.status === 'outcome_unknown') return { phase, state: 'unknown' };
    return { phase, state: 'current' };
  });
}

const VIEW: Record<PhaseState, { label: string; Icon: LucideIcon; tone: string }> = {
  done: { label: 'Done', Icon: Check, tone: 'text-success' },
  current: { label: 'In progress', Icon: Loader2, tone: 'text-info' },
  pending: { label: 'Waiting', Icon: CircleDashed, tone: 'text-text-muted' },
  failed: { label: 'Failed', Icon: CircleAlert, tone: 'text-danger' },
  cancelled: { label: 'Cancelled', Icon: Ban, tone: 'text-text-muted' },
  unknown: { label: 'Outcome unknown', Icon: CircleHelp, tone: 'text-danger' },
};

/** The phases of an operation in order, each with an icon and a word for its state (done, in progress, waiting, failed). */
export function OperationTimeline({
  operation,
  compact = false,
}: {
  operation: OperationDto;
  compact?: boolean;
}) {
  const states = phaseStates(operation);
  const terminal = TERMINAL.has(operation.status);
  return (
    <ol
      aria-label={`${deriveLabel(operation.type)} phases`}
      className={compact ? 'flex flex-wrap gap-x-4 gap-y-1' : 'flex flex-col gap-1'}
    >
      {states.map(({ phase, state }) => {
        const { label, Icon, tone } = VIEW[state];
        return (
          <li
            key={phase}
            className="flex items-center gap-2"
            aria-current={state === 'current' ? 'step' : undefined}
          >
            <Icon
              aria-hidden="true"
              className={`size-4 ${tone} ${state === 'current' && !terminal ? 'motion-safe:animate-spin' : ''}`}
            />
            <span className="font-medium">{deriveLabel(phase)}</span>
            <span className="text-sm text-text-muted">{label}</span>
          </li>
        );
      })}
    </ol>
  );
}

export const NOT_INTERRUPTIBLE = 'This phase cannot be interrupted safely';

/**
 * Whether Cancel is offered and usable. The server stays authoritative (it answers 409 OPERATION_NOT_CANCELLABLE);
 * this only mirrors its rules: only queued, running and waiting-to-retry operations can be cancelled, a destroy
 * never, and no operation in a phase where stopping it would leave the outcome unknown.
 */
export function cancelState(
  operation: Pick<OperationDto, 'type' | 'status' | 'phase'>,
): 'hidden' | 'enabled' | 'disabled' | 'requested' {
  if (operation.status === 'cancel_requested') return 'requested';
  if (!['queued', 'running', 'retry_wait'].includes(operation.status)) return 'hidden';
  if (operation.type === 'destroy') return 'disabled';
  if (operation.phase !== null && UNSAFE_PHASES[operation.type].includes(operation.phase)) return 'disabled';
  return 'enabled';
}

/** Retry exists only for a failed analyze, destroy or reconcile whose failure is retryable (API section 10). */
export function canRetryOperation(operation: Pick<OperationDto, 'type' | 'status' | 'failure'>): boolean {
  return (
    operation.status === 'failed' &&
    ['analyze', 'destroy', 'reconcile'].includes(operation.type) &&
    operation.failure?.class === 'retryable'
  );
}
