import { AppError } from '@cloudforge/core';
import type { Permission } from '@cloudforge/application';
import type { NextFunction, Request, Response, Router } from 'express';
import type { z } from 'zod';
import { getContext } from '../context.js';
import { wasSessionRejected } from '../middleware/authenticate.js';
import type { RequestContext } from '../context.js';
import { validate } from './validate.js';

/** Request seen by a route handler: validated `body` and `query`, plus the request context. */
export type TypedRequest<B, Q> = Omit<Request, 'body' | 'query'> & { body: B; query: Q; ctx: RequestContext };

/**
 * A `/v1` route. Every route declares the permission it needs (`public` and `authenticated` are the
 * only non-permission values). `handler` uses method syntax so routes with different body and query
 * types fit in one `RouteDef[]`.
 */
export type RouteDef<B, Q> = {
  method: 'get' | 'post' | 'put' | 'patch' | 'delete';
  path: string;
  permission: Permission | 'public' | 'authenticated';
  body?: z.ZodType<B>;
  query?: z.ZodType<Q>;
  idempotent?: boolean;
  /** Marker for the rate limiter (CF-021); not enforced yet. */
  rateLimit?: 'auth';
  handler(req: TypedRequest<B, Q>, res: Response): Promise<void>;
};

const registry = new Map<string, { method: string; path: string; permission: string }>();

/** Declares a route. Identity function that keeps the body and query types. */
export function route<B = unknown, Q = unknown>(def: RouteDef<B, Q>): RouteDef<B, Q> {
  return def;
}

/**
 * Checks the declared permission. `public` routes always pass. Other routes need a principal: an
 * anonymous request gets `SESSION_EXPIRED` when it carried a rejected session cookie, else
 * `UNAUTHENTICATED`. Until `can()` exists (CF-020) named permissions deny by default.
 */
function authorize(
  ctx: RequestContext,
  permission: RouteDef<unknown, unknown>['permission'],
  res: Response,
): void {
  if (permission === 'public') return;
  if (ctx.principal.kind === 'anonymous') {
    if (wasSessionRejected(res)) throw new AppError('SESSION_EXPIRED', 'The session has expired.');
    throw new AppError('UNAUTHENTICATED', 'Authentication is required.');
  }
  if (permission === 'authenticated') return;
  throw new AppError('FORBIDDEN', 'You do not have permission to perform this action.');
}

/**
 * Mounts routes on `router`: permission check, strict body/query validation, then the handler.
 * Each definition is recorded for {@link registeredRoutes}.
 *
 * @see docs/architecture/MODULES.md#3-package-internal-layout
 */
export function mountRoutes(router: Router, defs: RouteDef<unknown, unknown>[]): void {
  for (const def of defs) {
    registry.set(`${def.method} ${def.path}`, {
      method: def.method,
      path: def.path,
      permission: def.permission,
    });
    router[def.method](def.path, (req: Request, res: Response, next: NextFunction) => {
      const run = async (): Promise<void> => {
        const ctx = getContext(req);
        authorize(ctx, def.permission, res);
        const body: unknown = def.body === undefined ? req.body : validate(def.body, req.body);
        const query: unknown = def.query === undefined ? req.query : validate(def.query, req.query);
        // Express 5 defines `req.query` as a getter; an own property shadows it with the parsed value.
        Object.defineProperty(req, 'query', { value: query, writable: true, configurable: true });
        req.body = body;
        await def.handler(req as unknown as TypedRequest<unknown, unknown>, res);
      };
      run().catch(next);
    });
  }
}

/** Every mounted route with its declared permission (used by the route coverage test, CF-078). */
export function registeredRoutes(): readonly { method: string; path: string; permission: string }[] {
  return [...registry.values()];
}
