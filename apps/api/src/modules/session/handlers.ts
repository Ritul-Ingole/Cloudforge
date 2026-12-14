import type { SessionService } from '@cloudforge/application';
import { AppError } from '@cloudforge/core';
import { appendAudit } from '@cloudforge/db';
import type { Response } from 'express';
import type { ApiDeps } from '../../deps.js';
import { noContent, respond } from '../../http/respond.js';
import type { TypedRequest } from '../../http/route.js';
import { clearSessionCookie, sessionAbsoluteExpiry } from '../../middleware/authenticate.js';
import { toSessionDto } from './mappers.js';

function userPrincipal(req: TypedRequest<unknown, unknown>) {
  const { principal } = req.ctx;
  if (principal.kind !== 'user') throw new AppError('UNAUTHENTICATED', 'Authentication is required.');
  return principal;
}

/** `GET /v1/session`: the signed-in user, memberships, CSRF token and absolute expiry. */
export function getSession(deps: ApiDeps, sessions: SessionService) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const principal = userPrincipal(req);
    const expiresAt = sessionAbsoluteExpiry(res);
    const user = await deps.db.global.users.findById(principal.userId);
    if (user === null || expiresAt === undefined) {
      throw new AppError('SESSION_EXPIRED', 'The session has expired.');
    }
    const memberships = await deps.db.global.organizations.listByMember(user.id);
    respond(
      res,
      200,
      toSessionDto({
        user,
        csrfToken: sessions.csrfTokenFor(principal.sessionId),
        expiresAt,
        memberships: memberships.map((m) => ({ organization: m.organization, role: m.role })),
      }),
    );
  };
}

/** `POST /v1/auth/logout`: revokes the session, clears the cookie and writes `auth.logout`. */
export function logout(deps: ApiDeps, sessions: SessionService) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const principal = userPrincipal(req);
    await sessions.revoke(principal.sessionId);
    await appendAudit(deps.db, {
      organizationId: null,
      actor: { type: 'user', id: principal.userId },
      action: 'auth.logout',
      target: { kind: 'session', id: principal.sessionId },
      outcome: 'success',
      requestId: req.ctx.requestId,
    });
    clearSessionCookie(res, deps.config.http.cookieSecure);
    noContent(res);
  };
}
