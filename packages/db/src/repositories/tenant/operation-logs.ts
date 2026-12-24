import { sanitizeLine, systemClock } from '@cloudforge/core';
import type { Clock } from '@cloudforge/core';
import type { Db } from '../../db.js';
import type { LogLevel } from '../../generated/prisma/client.js';
import { fencedUpdateOperation, LeaseLostError } from '../../sql/operations-lease.js';
import type { FencedKey } from '../../sql/operations-lease.js';
import type { Client } from '../../types.js';

export type LogLineInput = { seq: number; ts: Date; level: LogLevel; phase: string | null; message: string };

const MAX_MESSAGE_LENGTH = 2000;

/** Log lines of operations of one organization. */
export function operationLogsRepository(c: Client, organizationId: string) {
  return {
    /** Highest `seq` stored for the operation, 0 when there is none. */
    async maxSeq(operationId: string): Promise<number> {
      const row = await c.operationLogLine.aggregate({
        where: { organizationId, operationId },
        _max: { seq: true },
      });
      return row._max.seq ?? 0;
    },
    async insertMany(operationId: string, attemptNumber: number, lines: LogLineInput[]): Promise<void> {
      await c.operationLogLine.createMany({
        data: lines.map((l) => ({ organizationId, operationId, attemptNumber, ...l })),
      });
    },
    list(operationId: string) {
      return c.operationLogLine.findMany({ where: { organizationId, operationId }, orderBy: { seq: 'asc' } });
    },
    /** The last `take` lines of one attempt, oldest first (the input of a diagnosis). */
    async tail(operationId: string, attemptNumber: number, take: number) {
      const rows = await c.operationLogLine.findMany({
        where: { organizationId, operationId, attemptNumber },
        orderBy: { seq: 'desc' },
        take,
      });
      return rows.reverse();
    },
    /** Lines with `seq > afterSeq`, oldest first, at most `take`; `attempt` keeps one attempt's lines. */
    page(operationId: string, afterSeq: number, take: number, attempt?: number) {
      return c.operationLogLine.findMany({
        where: {
          organizationId,
          operationId,
          seq: { gt: afterSeq },
          ...(attempt === undefined ? {} : { attemptNumber: attempt }),
        },
        orderBy: { seq: 'asc' },
        take,
      });
    },
  };
}

export type OperationLogsRepository = ReturnType<typeof operationLogsRepository>;

export type LogWriterOptions = {
  clock?: Clock;
  /** Flush this long after the first buffered line. Default 1000. */
  flushMs?: number;
  /** Flush at once when this many lines are buffered. Default 50. */
  maxLines?: number;
  /** Called when a background flush fails (the lines of a lost lease are dropped). */
  onError?: (err: unknown) => void;
};

/**
 * Buffers sanitized log lines and writes them in one fenced transaction. `flush()` rejects with
 * `LeaseLostError` when the lease is gone; the lines are dropped then. Other errors keep the lines
 * for the next flush.
 */
export function createLogWriter(
  db: Db,
  key: FencedKey & { attemptNumber: number },
  opts: LogWriterOptions = {},
): { log(level: LogLevel, message: string, phase: string | null): void; flush(): Promise<void> } {
  const clock = opts.clock ?? systemClock;
  const flushMs = opts.flushMs ?? 1000;
  const maxLines = opts.maxLines ?? 50;
  let buffer: Omit<LogLineInput, 'seq'>[] = [];
  let timer: NodeJS.Timeout | undefined;
  let nextSeq: number | undefined;
  let chain: Promise<void> = Promise.resolve();

  async function write(): Promise<void> {
    const lines = buffer;
    buffer = [];
    if (lines.length === 0) return;
    try {
      await db.withTransaction(async (tx) => {
        await fencedUpdateOperation(tx, key, {});
        const repo = tx.forOrg(key.organizationId).operationLogs;
        const first = nextSeq ?? (await repo.maxSeq(key.id)) + 1;
        await repo.insertMany(
          key.id,
          key.attemptNumber,
          lines.map((l, i) => ({ ...l, seq: first + i })),
        );
        nextSeq = first + lines.length;
      });
    } catch (err) {
      if (!(err instanceof LeaseLostError)) buffer = [...lines, ...buffer];
      throw err;
    }
  }

  function flush(): Promise<void> {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    const run = chain.then(write);
    chain = run.catch(() => undefined);
    return run;
  }

  function background(): void {
    flush().catch((err: unknown) => opts.onError?.(err));
  }

  return {
    log(level, message, phase) {
      buffer.push({
        ts: clock.now(),
        level,
        phase,
        message: sanitizeLine(message).slice(0, MAX_MESSAGE_LENGTH),
      });
      if (buffer.length >= maxLines) background();
      else if (timer === undefined) {
        timer = setTimeout(() => {
          timer = undefined;
          background();
        }, flushMs);
        timer.unref();
      }
    },
    flush,
  };
}
