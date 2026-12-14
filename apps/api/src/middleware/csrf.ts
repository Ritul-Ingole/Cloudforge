import type { SessionService } from '@cloudforge/application';
import { AppError } from '@cloudforge/core';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { getContext } from '../context.js';

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const DEV_LOGIN_PATH = '/v1/auth/dev-login';

/** The request's origin: the `Origin` header, else the origin of `Referer`. */
function presentedOrigin(req: Request): string | undefined {
  const origin = req.get('origin');
  if (origin !== undefined && origin !== '') return origin;
  const referer = req.get('referer');
  if (referer !== undefined && URL.canParse(referer)) return new URL(referer).origin;
  return undefined;
}

/**
 * Layered CSRF defense for cookie-authenticated unsafe requests: the origin must equal `WEB_ORIGIN`
 * (`ORIGIN_FORBIDDEN`, checked first), then `X-CSRF-Token` must match (`CSRF_INVALID`). Dev login has
 * no session yet, so it skips the token but still rejects a browser `Origin` that is not `WEB_ORIGIN`.
 *
 * @see docs/specs/AUTH_AND_TENANCY.md#2-sessions
 */
export function csrf(sessions: SessionService, opts: { webOrigin: string }): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!UNSAFE_METHODS.has(req.method)) {
      next();
      return;
    }
    if (req.path === DEV_LOGIN_PATH) {
      const origin = req.get('origin');
      if (origin !== undefined && origin !== opts.webOrigin) {
        next(new AppError('ORIGIN_FORBIDDEN', 'The request origin is not allowed.'));
        return;
      }
      next();
      return;
    }
    const { principal } = getContext(req);
    if (principal.kind !== 'user') {
      next();
      return;
    }
    if (presentedOrigin(req) !== opts.webOrigin) {
      next(new AppError('ORIGIN_FORBIDDEN', 'The request origin is not allowed.'));
      return;
    }
    if (!sessions.verifyCsrf(principal.sessionId, req.get('x-csrf-token'))) {
      next(new AppError('CSRF_INVALID', 'The CSRF token is missing or invalid.'));
      return;
    }
    next();
  };
}
