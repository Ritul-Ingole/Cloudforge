import { AppError } from '@cloudforge/core';
import type { Permission } from '@cloudforge/application';
import type { NextFunction, Request, Response, Router } from 'express';
import type { z } from 'zod';
import { getContext } from '../context.js';
import { bearerFailure, wasSessionRejected } from '../middleware/authenticate.js';
import type { AuthzRequest } from '../middleware/authorize.js';
import type { IdempotencyRunner } from '../middleware/idempotency.js';
import type { RequestContext } from '../context.js';
import { validate } from './validate.js';

/** Request seen by a route handler: validated `body` and `query`, plus the request context. */
export type TypedRequest<B, Q> = Omit<Request, 'body' | 'query'> & { body: B; query: Q; ctx: RequestContext };

/**
 * What a route answers for one status. A Zod schema is a JSON body, `null` is no body (204, redirects) and `stream` is
 * a server-sent event stream.
 */
export type ResponseSpec = z.ZodType | null | { stream: 'text/event-stream' };

/**
 * A `/v1` route. Every route declares the permission it needs (`public` and `authenticated` are the
 * only non-permission values). `handler` uses method syntax so routes with different body and query
 * types fit in one `RouteDef[]`.
 */
export type RouteDef<B, Q> = {
  method: 'get' | 'post' | 'put' | 'patch' | 'delete';
  path: string;
  permission: Permission | 'public' | 'authenticated';
  /** `session` marks a route that API.md lists as `S` only: an API key is refused whatever its scopes. */
  auth?: 'session';
  body?: z.ZodType<B>;
  query?: z.ZodType<Q>;
  /** Honor `Idempotency-Key` for this route (API section 12). */
  idempotent?: boolean;
  /**
   * Dotted JSON paths of the response that are shown once (secrets). They are replaced with
   * `[shown-once]` in the stored copy only, so a replay never reveals them.
   */
  shownOnce?: readonly string[];
  /**
   * OpenAPI facts (API.md operation tables). All optional in the type: the document generator throws for a route that
   * has no `operationId`, so a route that is not documented yet cannot reach the document by mistake.
   */
  operationId?: string;
  summary?: string;
  /** Success responses by status. A redirect is a `302` with `null`. */
  responses?: Readonly<Record<number, ResponseSpec>>;
  /** Error statuses the operation can return beyond those every route has (400, 401, 403, 404, 429, 500). */
  errors?: readonly number[];
  /** Marker for the rate limiter (CF-021); not enforced yet. */
  rateLimit?: 'auth';
  handler(req: TypedRequest<B, Q>, res: Response): Promise<void>;
};

const registry = new Map<string, { method: string; path: string; permission: string }>();
const rateLimitMarkers = new Map<string, { method: string; path: string }>();

/** Declares a route. Identity function that keeps the body and query types. */
export function route<B = unknown, Q = unknown>(def: RouteDef<B, Q>): RouteDef<B, Q> {
  return def;
}

/** Enforces a named permission for the current request (see `middleware/authorize.ts`). */
export type RouteAuthorizer = {
  check(req: AuthzRequest, permission: Permission, method: string): Promise<void>;
  /** Runs `fn` and records a sampled `authz.denied` row when it fails with a denial on an unsafe method. */
  guard<T>(req: AuthzRequest, permission: Permission, fn: () => Promise<T>): Promise<T>;
};

/**
 * Checks the declared permission. `public` routes always pass. Other routes need a principal: an
 * anonymous request gets `SESSION_EXPIRED` when it carried a rejected session cookie, else
 * `UNAUTHENTICATED`. Named permissions are then checked by the authorizer.
 */
async function authorize(
  req: Request,
  res: Response,
  def: RouteDef<unknown, unknown>,
  authorizer: RouteAuthorizer,
): Promise<void> {
  const { permission } = def;
  const { principal } = getContext(req);
  // Before the permission check: a key that holds the permission is still refused on a session-only route.
  if (def.auth === 'session' && principal.kind === 'api_key') {
    // `guard` writes the sampled `authz.denied` row. For `public` and `authenticated` routes that name is recorded.
    await authorizer.guard(req as unknown as TypedRequest<unknown, unknown>, permission as Permission, () =>
      Promise.reject(new AppError('SCOPE_INSUFFICIENT', 'This endpoint requires a signed-in user.')),
    );
  }
  if (permission === 'public') return;
  if (getContext(req).principal.kind === 'anonymous') {
    if (wasSessionRejected(res)) throw new AppError('SESSION_EXPIRED', 'The session has expired.');
    if (bearerFailure(res) === 'API_KEY_REVOKED') {
      throw new AppError('API_KEY_REVOKED', 'The API key was revoked or has expired.');
    }
    throw new AppError('UNAUTHENTICATED', 'Authentication is required.');
  }
  if (permission === 'authenticated') return;
  await authorizer.check(req as unknown as TypedRequest<unknown, unknown>, permission, def.method);
}

/**
 * Mounts routes on `router`: permission check, strict body/query validation, then the handler.
 * Each definition is recorded for {@link registeredRoutes}.
 *
 * @see docs/architecture/MODULES.md#3-package-internal-layout
 */
export function mountRoutes(
  router: Router,
  defs: RouteDef<unknown, unknown>[],
  authorizer: RouteAuthorizer,
  idempotency: IdempotencyRunner,
): void {
  for (const def of defs) {
    registry.set(`${def.method} ${def.path}`, {
      method: def.method,
      path: def.path,
      permission: def.permission,
    });
    if (def.rateLimit === 'auth') {
      rateLimitMarkers.set(`${def.method} ${def.path}`, { method: def.method, path: def.path });
    }
    router[def.method](def.path, (req: Request, res: Response, next: NextFunction) => {
      const run = async (): Promise<void> => {
        await authorize(req, res, def, authorizer);
        const body: unknown = def.body === undefined ? req.body : validate(def.body, req.body);
        const query: unknown = def.query === undefined ? req.query : validate(def.query, req.query);
        // Express 5 defines `req.query` as a getter; an own property shadows it with the parsed value.
        Object.defineProperty(req, 'query', { value: query, writable: true, configurable: true });
        req.body = body;
        const typed = req as unknown as TypedRequest<unknown, unknown>;
        // Order: authenticate, authorize, validate, then idempotency, then the handler.
        if (def.idempotent === true) {
          await idempotency.run(req, res, def, () => def.handler(typed, res));
        } else {
          await def.handler(typed, res);
        }
      };
      run().catch(next);
    });
  }
}

/** Every mounted route with its declared permission (used by the route coverage test, CF-078). */
export function registeredRoutes(): readonly { method: string; path: string; permission: string }[] {
  return [...registry.values()];
}

/** Routes declared with `rateLimit: 'auth'` (used to check the rate limiter's path classes). */
export function routesMarkedAuthRateLimit(): readonly { method: string; path: string }[] {
  return [...rateLimitMarkers.values()];
}
