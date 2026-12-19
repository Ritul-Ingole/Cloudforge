import type { OperationService } from '@cloudforge/application';
import type { ListOperationsQuery } from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import type { OperationRow } from '@cloudforge/db';
import type { Response } from 'express';
import { paginate } from '../../http/paginate.js';
import { respond } from '../../http/respond.js';
import type { TypedRequest } from '../../http/route.js';
import { pathUuid } from '../../http/validate.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { toOperationDto } from './mappers.js';

function orgId(req: TypedRequest<unknown, unknown>): string {
  const org = req.ctx.org;
  if (org === undefined) throw new AppError('NOT_FOUND', 'Organization not found.');
  return org.id;
}

const operationId = (req: TypedRequest<unknown, unknown>): string =>
  pathUuid(req.params['operationId'], 'operationId');

/** `GET /v1/orgs/{orgId}/operations`, newest first. */
export function listOperations(operations: OperationService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, ListOperationsQuery>, res: Response): Promise<void> => {
    const { limit, cursor, environmentId, projectId, type, status } = req.query;
    const subject = await authz.subject(req);
    const views = new Map<string, Awaited<ReturnType<OperationService['get']>>>();
    const page = await paginate<OperationRow>({
      limit,
      cursor,
      sort: { field: 'createdAt', dir: 'desc' },
      keyKind: 'iso-date',
      fetch: async (after, take) => {
        const found = await operations.list(
          orgId(req),
          subject,
          {
            ...(environmentId === undefined ? {} : { environmentId }),
            ...(projectId === undefined ? {} : { projectId }),
            ...(type === undefined ? {} : { type }),
            status,
          },
          after === null ? null : { k: String(after.k), id: after.id },
          take,
        );
        for (const view of found) views.set(view.row.id, view);
        return found.map((v) => v.row);
      },
      keyOf: (row) => row.createdAt.toISOString(),
      idOf: (row) => row.id,
    });
    respond(res, 200, {
      items: page.items.map((row) => {
        const view = views.get(row.id);
        if (view === undefined) throw new AppError('INTERNAL', 'Operation view missing.');
        return toOperationDto(view);
      }),
      nextCursor: page.nextCursor,
    });
  };
}

/** `GET /v1/orgs/{orgId}/operations/{operationId}`. */
export function getOperation(operations: OperationService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    respond(
      res,
      200,
      toOperationDto(await operations.get(orgId(req), await authz.subject(req), operationId(req))),
    );
  };
}

/** `POST /v1/orgs/{orgId}/operations/{operationId}/cancel`. */
export function cancelOperation(operations: OperationService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const id = operationId(req);
    const view = await authz.guard(req, 'operations.cancel', async () =>
      operations.cancel(orgId(req), await authz.subject(req), id, { requestId: req.ctx.requestId }),
    );
    respond(res, 200, toOperationDto(view));
  };
}

/** `POST /v1/orgs/{orgId}/operations/{operationId}/retry`. Answers 202 with the new operation. */
export function retryOperation(operations: OperationService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const id = operationId(req);
    const view = await authz.guard(req, 'operations.retry', async () =>
      operations.retry(orgId(req), await authz.subject(req), id, { requestId: req.ctx.requestId }),
    );
    respond(res, 202, { operation: toOperationDto(view) });
  };
}
