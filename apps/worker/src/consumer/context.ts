import type { FailureCode } from '@cloudforge/contracts';
import type { Clock, Logger } from '@cloudforge/core';
import { createLogWriter, fencedUpdateOperation, LeaseLostError } from '@cloudforge/db';
import type { FencedKey, OperationRow, TenantRepositories, TxDb } from '@cloudforge/db';
import type { RepoSourceFactory } from '../adapters/repo-provider.js';
import type { ApplicationServices, WorkerDeps } from '../deps.js';
import { phaseRank } from './outcome.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/**
 * What a handler gets. QUEUE_AND_WORKER section 5 also lists `adapters` and `ai`; they arrive with
 * the provisioner and ai packages. `services` holds the transition and analysis-run services for now.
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
  | { kind: 'failed'; code: FailureCode; message: string }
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
      phase = next;
    },
    log(level, message) {
      writer.log(level, message, phase);
      return Promise.resolve();
    },
    repos: deps.db.forOrg(orgId),
    services: deps.services,
    sources: deps.sources,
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
  };
}
