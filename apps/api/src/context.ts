import { AppError } from '@cloudforge/core';
import type { ApiKeyScope, Role } from '@cloudforge/contracts';
import type { Request } from 'express';

/** Who made the request. Set only by the authenticate middleware. */
export type Principal =
  | { kind: 'user'; userId: string; sessionId: string; isDevUser: boolean }
  | { kind: 'api_key'; apiKeyId: string; organizationId: string; scopes: ApiKeyScope[] }
  | { kind: 'anonymous' };

/**
 * Per-request context. Handlers read identity from here, never from headers.
 *
 * @see docs/specs/AUTH_AND_TENANCY.md#1-request-context
 */
export type RequestContext = {
  requestId: string;
  correlationId: string;
  principal: Principal;
  org?: { id: string; slug: string; role: Role | null };
  ip: string;
  userAgent: string | null;
};

type WithContext = Request & { ctx?: RequestContext };

/** Attaches the context to `req.ctx`. Called once by the request-id middleware. */
export function setContext(req: Request, ctx: RequestContext): void {
  (req as WithContext).ctx = ctx;
}

/** Returns `req.ctx`. Throws `INTERNAL` if the request-id middleware did not run. */
export function getContext(req: Request): RequestContext {
  const ctx = (req as WithContext).ctx;
  if (ctx === undefined) throw new AppError('INTERNAL', 'Request context is missing.');
  return ctx;
}
