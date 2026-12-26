import type { FailureCode } from '@cloudforge/contracts';
import type { Clock, Logger } from '@cloudforge/core';
import { createLogWriter, fencedUpdateOperation, LeaseLostError } from '@cloudforge/db';
import { startSpan } from '@cloudforge/observability';
import type { ManualSpan } from '@cloudforge/observability';
import type { FencedKey, OperationRow, TenantRepositories, TxDb } from '@cloudforge/db';
import type { RepoSourceFactory } from '../adapters/repo-provider.js';
import type { ApplicationServices, WorkerDeps } from '../deps.js';
import { phaseRank } from './outcome.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/**
 * What a handler gets. QUEUE_AND_WORKER section 5 also lists `ai`; it arrives with the ai package (not
 * present yet). `services` holds the transition and analysis-run services for now. `settings` is an
 * addition (CF-050): the two configuration values the prepare handler reads.
 */
export type HandlerContext = {
  operation: OperationRow;
  fencingToken: bigint;
  attempt: number;
  /** Aborted on lease loss (reason `lease_lost`) or forced shutdown (reason `forced_shutdown`). */
  signal: AbortSignal;
  isCancelRequested(): boolean;
  isShuttingDown(): boolean;
  /** Fenced update of the phase, `operation.phase_changed` and the attempt's `phase_reached`. */
  setPhase(phase: string): Promise<void>;
  /** Sanitized and buffered (flush after 1 s or 50 lines). */
  log(level: LogLevel, message: string): Promise<void>;
  repos: TenantRepositories;
  services: ApplicationServices;
  /** The `RepoSource` of a repository (fixtures and GitHub). */
  sources: RepoSourceFactory;
  /** One provisioner adapter per target kind (QUEUE_AND_WORKER section 5 `adapters`). */
  adapters: WorkerDeps['adapters'];
  settings: { dataDir: string; planExecutionTtlHours: number };
  clock: Clock;
  logger: Logger;
};

export type HandlerOutcome =
  | {
      kind: 'succeeded';
      result: Record<string, unknown>;
      /**
       * Extension of QUEUE_AND_WORKER section 5 (CF-048; CF-050 and CF-052 are expected to use it too).
       * Runs inside the outcome transaction, after the fenced update (a stale token never reaches it)
       * and before the move to `succeeded`. If it throws, everything rolls back and the message stays.
       */
      commit?(tx: TxDb): Promise<void>;
    }
  | {
      kind: 'failed';
      code: FailureCode;
      message: string;
      /**
       * Extension of QUEUE_AND_WORKER section 5 (CF-050). Runs in the outcome transaction only when the
       * operation ends `failed` for good (a non-retryable code, or the attempts are used up), after the
       * fenced update and before the move to `failed`. It never runs for `retry_wait`, for a failure that
       * needs the reaper (`outcome_unknown`) or when a cancel request turns the failure into `cancelled`.
       * If it throws, everything rolls back.
       */
      commit?(tx: TxDb): Promise<void>;
    }
  | { kind: 'cancelled' }
  | { kind: 'interrupted' }
  | {
      kind: 'outcome_unknown';
      code: 'TF_OUTCOME_UNKNOWN' | 'TF_TIMEOUT' | 'TF_STATE_MISMATCH';
      message: string;
    };

export type OperationHandler = (ctx: HandlerContext) => Promise<HandlerOutcome>;

/** The context plus what the consumer needs after the handler returns. */
export type ContextHandle = {
  ctx: HandlerContext;
  currentPhase(): string | null;
  /** Called by the heartbeat. */
  markCancelRequested(): void;
  /** Called by the heartbeat; aborts the signal with reason `lease_lost`. */
  markLeaseLost(): void;
  flushLogs(): Promise<void>;
  /** Ends the span and records the duration of the phase that is still open. Safe to call more than once. */
  endPhase(): void;
};

export function createHandlerContext(
  deps: WorkerDeps,
  input: {
    operation: OperationRow;
    key: FencedKey;
    attempt: number;
    abort: AbortController;
    isShuttingDown(): boolean;
  },
): ContextHandle {
  const { operation, key, attempt, abort } = input;
  const orgId = key.organizationId;
  let cancelRequested = false;
  let phase: string | null = null;
  let phaseSpan: ManualSpan | null = null;
  let phaseStarted = 0;

  /** Ends the open phase: its span, and `cf_operation_phase_duration_seconds` for it. */
  const endPhase = (): void => {
    if (phase === null || phaseSpan === null) return;
    phaseSpan.end();
    deps.telemetry.record(
      'cf_operation_phase_duration_seconds',
      (deps.clock.now().getTime() - phaseStarted) / 1000,
      {
        type: operation.type,
        phase,
      },
    );
    phaseSpan = null;
  };

  const markLeaseLost = (): void => {
    if (!abort.signal.aborted) abort.abort(new LeaseLostError());
  };
  const writer = createLogWriter(
    deps.db,
    { ...key, attemptNumber: attempt },
    {
      clock: deps.clock,
      onError: (err) => {
        if (err instanceof LeaseLostError) markLeaseLost();
        else deps.logger.warn({ operationId: operation.id }, 'log flush failed');
      },
    },
  );

  const ctx: HandlerContext = {
    operation,
    fencingToken: key.fencingToken,
    attempt,
    signal: abort.signal,
    isCancelRequested: () => cancelRequested,
    isShuttingDown: () => input.isShuttingDown(),
    async setPhase(next) {
      if (abort.signal.reason instanceof LeaseLostError) throw abort.signal.reason;
      await deps.db.withTransaction(async (tx) => {
        await fencedUpdateOperation(tx, key, {});
        const org = tx.forOrg(orgId);
        const row = await org.operations.get(operation.id);
        if (row === null) throw new LeaseLostError();
        await deps.services.transitions.operation(tx, {
          organizationId: orgId,
          operationId: operation.id,
          to: row.status,
          phase: next,
        });
        const current = await org.operationAttempts.get(operation.id, attempt);
        const keep =
          current?.phaseReached != null &&
          phaseRank(operation.type, current.phaseReached) > phaseRank(operation.type, next);
        if (!keep) await org.operationAttempts.setPhaseReached(operation.id, attempt, next);
      });
      endPhase();
      phase = next;
      phaseStarted = deps.clock.now().getTime();
      phaseSpan = startSpan('operation.phase', { 'cf.phase': next, 'cf.operation.type': operation.type });
    },
    log(level, message) {
      writer.log(level, message, phase);
      return Promise.resolve();
    },
    repos: deps.db.forOrg(orgId),
    services: deps.services,
    sources: deps.sources,
    adapters: deps.adapters,
    settings: { dataDir: deps.dataDir, planExecutionTtlHours: deps.planExecutionTtlHours },
    clock: deps.clock,
    logger: deps.logger,
  };

  return {
    ctx,
    currentPhase: () => phase,
    markCancelRequested: () => {
      cancelRequested = true;
    },
    markLeaseLost,
    flushLogs: () => writer.flush(),
    endPhase,
  };
}
