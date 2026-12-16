import type { ApiKeyService, SessionService } from '@cloudforge/application';
import { parseCookie, stringifySetCookie } from 'cookie';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { getContext } from '../context.js';

export const SESSION_COOKIE = 'cf_session';
/** Absolute session lifetime in seconds (7 days), used as the cookie `Max-Age`. */
const COOKIE_MAX_AGE_SECONDS = 604_800;

const REJECTED_KEY = 'sessionRejected';
const EXPIRY_KEY = 'sessionAbsoluteExpiresAt';
const BEARER_FAILURE_KEY = 'bearerFailure';

/** True when the request carried a session cookie that was unknown, expired or revoked. */
export function wasSessionRejected(res: Response): boolean {
  const value: unknown = res.locals[REJECTED_KEY];
  return value === true;
}

/** Absolute expiry of the authenticated session, set by {@link authenticate}. */
export function sessionAbsoluteExpiry(res: Response): Date | undefined {
  const value: unknown = res.locals[EXPIRY_KEY];
  return value instanceof Date ? value : undefined;
}

/** Why a presented bearer key was refused, or undefined when none was presented or it was accepted. */
export function bearerFailure(res: Response): 'UNAUTHENTICATED' | 'API_KEY_REVOKED' | undefined {
  const value: unknown = res.locals[BEARER_FAILURE_KEY];
  return value === 'UNAUTHENTICATED' || value === 'API_KEY_REVOKED' ? value : undefined;
}

/** Sets the session cookie: HttpOnly, SameSite=Lax, Path=/, 7 days, `Secure` when configured. */
export function setSessionCookie(res: Response, token: string, secure: boolean): void {
  res.append(
    'Set-Cookie',
    stringifySetCookie({
      name: SESSION_COOKIE,
      value: token,
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: COOKIE_MAX_AGE_SECONDS,
      secure,
    }),
  );
}

/** Clears the session cookie with the same attributes and `Max-Age=0`. */
export function clearSessionCookie(res: Response, secure: boolean): void {
  res.append(
    'Set-Cookie',
    stringifySetCookie({
      name: SESSION_COOKIE,
      value: '',
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: 0,
      secure,
    }),
  );
}

const BEARER = /^bearer\s+/i;

/**
 * Resolves the principal. A bearer header always wins and the cookie is never consulted: a valid
 * API key becomes an `api_key` principal; a refused one leaves the request anonymous and records
 * why, so routes that require auth answer `UNAUTHENTICATED` or `API_KEY_REVOKED` while public
 * routes still work. Otherwise a session cookie is validated; a bad one is cleared and flagged so
 * protected routes answer `SESSION_EXPIRED`.
 *
 * @see docs/specs/AUTH_AND_TENANCY.md#2-sessions
 */
export function authenticate(
  sessions: SessionService,
  apiKeys: ApiKeyService,
  opts: { cookieSecure: boolean },
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const run = async (): Promise<void> => {
      const ctx = getContext(req);
      ctx.principal = { kind: 'anonymous' };
      const authorization = req.get('authorization') ?? '';
      if (BEARER.test(authorization)) {
        const result = await apiKeys.authenticate(authorization.replace(BEARER, '').trim());
        if (result.ok) {
          ctx.principal = {
            kind: 'api_key',
            apiKeyId: result.apiKeyId,
            organizationId: result.organizationId,
            scopes: result.scopes,
          };
        } else {
          res.locals[BEARER_FAILURE_KEY] = result.code;
        }
        return;
      }
      const token = parseCookie(req.headers.cookie ?? '')[SESSION_COOKIE];
      if (token === undefined || token === '') return;
      const result = await sessions.validate(token);
      if (!result.ok) {
        res.locals[REJECTED_KEY] = true;
        clearSessionCookie(res, opts.cookieSecure);
        return;
      }
      ctx.principal = {
        kind: 'user',
        userId: result.userId,
        sessionId: result.sessionId,
        isDevUser: result.isDevUser,
      };
      res.locals[EXPIRY_KEY] = result.absoluteExpiresAt;
    };
    run().then(() => {
      next();
    }, next);
  };
}
