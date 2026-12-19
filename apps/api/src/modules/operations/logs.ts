import type { OperationService } from '@cloudforge/application';
import type { ListOperationLogsQuery, LogLineDto, OperationLogsResponse } from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import type { OperationLogLineRow } from '@cloudforge/db';
import type { Response } from 'express';
import { respond } from '../../http/respond.js';
import type { TypedRequest } from '../../http/route.js';
import { pathUuid } from '../../http/validate.js';
import type { Authorizer } from '../../middleware/authorize.js';

/** A stored log line as `LogLineDto` (API section 10). */
export function toLogLineDto(row: OperationLogLineRow): LogLineDto {
  return {
    seq: row.seq,
    ts: row.ts.toISOString(),
    level: row.level,
    phase: row.phase,
    attempt: row.attemptNumber,
    message: row.message,
  };
}

/**
 * `GET /v1/orgs/{orgId}/operations/{operationId}/logs`: lines after `afterSeq`, oldest first.
 *
 * @see docs/specs/API.md#10-operations-logs-and-streaming
 */
export function getOperationLogs(operations: OperationService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, ListOperationLogsQuery>, res: Response): Promise<void> => {
    const org = req.ctx.org;
    if (org === undefined) throw new AppError('NOT_FOUND', 'Organization not found.');
    const { afterSeq, limit, attempt } = req.query;
    const page = await operations.logs(
      org.id,
      await authz.subject(req),
      pathUuid(req.params['operationId'], 'operationId'),
      { afterSeq, limit, attempt },
    );
    const body: OperationLogsResponse = {
      items: page.items.map(toLogLineDto),
      nextAfterSeq: page.nextAfterSeq,
    };
    respond(res, 200, body);
  };
}
