import type { SessionService } from '@cloudforge/application';
import { AppError } from '@cloudforge/core';
import { appendAudit } from '@cloudforge/db';
import { z } from 'zod';
import type { ApiDeps } from '../../deps.js';
import { route } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import { respond } from '../../http/respond.js';
import { setSessionCookie } from '../../middleware/authenticate.js';
import { toSessionDto } from '../session/mappers.js';
import { SessionDtoSchema } from '@cloudforge/contracts';

const DevLoginBody = z.strictObject({ email: z.string().min(1).max(254) });

/** True only when dev login is enabled and the process is not production. */
export function devLoginEnabled(deps: ApiDeps): boolean {
  return deps.config.auth.devLoginEnabled && deps.config.nodeEnv !== 'production';
}

/**
 * `POST /v1/auth/dev-login`. Not mounted unless {@link devLoginEnabled}, so a disabled endpoint, an
 * unknown email and a non-dev user all produce the same `404`.
 *
 * @see docs/specs/AUTH_AND_TENANCY.md#3-dev-login
 */
export function devLoginRoutes(deps: ApiDeps, sessions: SessionService): RouteDef<unknown, unknown>[] {
  if (!devLoginEnabled(deps)) return [];
  return [
    route({
      method: 'post',
      path: '/v1/auth/dev-login',
      operationId: 'devLogin',
      summary: 'Dev login',
      responses: { 200: SessionDtoSchema },
      errors: [404, 429],
      permission: 'public',
      rateLimit: 'auth',
      body: DevLoginBody,
      handler: async (req, res) => {
        const user = await deps.db.global.users.findByEmailInsensitive(req.body.email);
        if (user?.isDevUser !== true) throw new AppError('NOT_FOUND', 'Resource not found.');
        const session = await sessions.create(user.id, {
          ip: req.ctx.ip,
          userAgent: req.ctx.userAgent,
        });
        await appendAudit(deps.db, {
          organizationId: null,
          actor: { type: 'user', id: user.id },
          action: 'auth.dev_login',
          target: { kind: 'user', id: user.id },
          outcome: 'success',
          requestId: req.ctx.requestId,
        });
        const memberships = await deps.db.global.organizations.listByMember(user.id);
        setSessionCookie(res, session.token, deps.config.http.cookieSecure);
        respond(
          res,
          200,
          toSessionDto({
            user,
            csrfToken: sessions.csrfTokenFor(session.sessionId),
            expiresAt: session.absoluteExpiresAt,
            memberships: memberships.map((m) => ({ organization: m.organization, role: m.role })),
          }),
        );
      },
    }),
  ];
}
