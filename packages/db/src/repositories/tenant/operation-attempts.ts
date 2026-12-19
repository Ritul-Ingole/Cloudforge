import { newId } from '@cloudforge/core';
import type { AttemptOutcome } from '../../generated/prisma/client.js';
import type { Client, OperationAttemptRow } from '../../types.js';

/** Attempts of operations of one organization. Written by the worker only, after a fenced update. */
export function operationAttemptsRepository(c: Client, organizationId: string) {
  return {
    get(operationId: string, attemptNumber: number): Promise<OperationAttemptRow | null> {
      return c.operationAttempt.findUnique({
        where: { operationId_attemptNumber: { operationId, attemptNumber } },
      });
    },
    /**
     * Starts an attempt. A row with the same number is reused when an interrupted attempt was given
     * back: its worker, token, start time and outcome are reset and `phase_reached` is kept.
     */
    async start(input: {
      operationId: string;
      attemptNumber: number;
      workerId: string;
      fencingToken: bigint;
      startedAt: Date;
    }): Promise<void> {
      await c.operationAttempt.upsert({
        where: {
          operationId_attemptNumber: { operationId: input.operationId, attemptNumber: input.attemptNumber },
        },
        create: { id: newId(), organizationId, ...input },
        update: {
          workerId: input.workerId,
          fencingToken: input.fencingToken,
          startedAt: input.startedAt,
          finishedAt: null,
          outcome: 'running',
          failureCode: null,
        },
      });
    },
    async setPhaseReached(operationId: string, attemptNumber: number, phase: string): Promise<void> {
      await c.operationAttempt.updateMany({
        where: { organizationId, operationId, attemptNumber },
        data: { phaseReached: phase },
      });
    },
    async finish(
      operationId: string,
      attemptNumber: number,
      data: { outcome: AttemptOutcome; failureCode: string | null; finishedAt: Date },
    ): Promise<void> {
      await c.operationAttempt.updateMany({ where: { organizationId, operationId, attemptNumber }, data });
    },
    /** True when `operation.started` was already recorded for this operation. */
    async hasStartedEvent(operationId: string): Promise<boolean> {
      const row = await c.domainEvent.findFirst({
        where: { organizationId, type: 'operation.started', subjectId: operationId },
        select: { seq: true },
      });
      return row !== null;
    },
  };
}

export type OperationAttemptsRepository = ReturnType<typeof operationAttemptsRepository>;
