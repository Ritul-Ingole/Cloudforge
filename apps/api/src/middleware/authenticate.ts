import type { SessionService } from '@cloudforge/application';
import { parseCookie, stringifySetCookie } from 'cookie';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { getContext } from '../context.js';

export const SESSION_COOKIE = 'cf_session';
/** Absolute session lifetime in seconds (7 days), used as the cookie `Max-Age`. */
const COOKIE_MAX_AGE_SECONDS = 604_800;

const REJECTED_KEY = 'sessionRejected';
const EXPIRY_KEY = 'sessionAbsoluteExpiresAt';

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

const BEARER = /^bearer\s/i;

/**
 * Resolves the principal. A bearer header wins over the cookie; API keys arrive in CF-021, so a
 * bearer request stays anonymous and routes that require auth answer `UNAUTHENTICATED`. A cookie
 * that does not validate is cleared and flagged so protected routes answer `SESSION_EXPIRED`;
 * public routes still work anonymously.
 *
 * @see docs/specs/AUTH_AND_TENANCY.md#2-sessions
 */
export function authenticate(sessions: SessionService, opts: { cookieSecure: boolean }): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const run = async (): Promise<void> => {
      const ctx = getContext(req);
      ctx.principal = { kind: 'anonymous' };
      if (BEARER.test(req.get('authorization') ?? '')) return;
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
