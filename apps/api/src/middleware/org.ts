import { AppError } from '@cloudforge/core';
import type { NextFunction, Request, RequestHandler, Response } from 'express';

/**
 * Tenant resolution stub: every `/v1/orgs/:orgId/*` request is `NOT_FOUND` until memberships and
 * RBAC arrive in CF-020. No org route can return data before then.
 *
 * @see docs/specs/AUTH_AND_TENANCY.md#7-tenant-resolution
 */
export function resolveOrg(): RequestHandler {
  return (_req: Request, _res: Response, next: NextFunction) => {
    next(new AppError('NOT_FOUND', 'Resource not found.'));
  };
}
