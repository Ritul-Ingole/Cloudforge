import type { SessionService } from '@cloudforge/application';
import type { ApiDeps } from '../../deps.js';
import { route } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import { getSession, logout } from './handlers.js';
import { SessionDtoSchema } from '@cloudforge/contracts';

/**
 * `GET /v1/session` and `POST /v1/auth/logout`.
 *
 * @see docs/specs/API.md#5-session-and-identity
 */
export function sessionRoutes(deps: ApiDeps, sessions: SessionService): RouteDef<unknown, unknown>[] {
  return [
    route({
      method: 'get',
      path: '/v1/session',
      operationId: 'getSession',
      summary: 'Get session',
      responses: { 200: SessionDtoSchema },
      errors: [401],
      permission: 'authenticated',
      handler: getSession(deps, sessions),
    }),
    route({
      method: 'post',
      path: '/v1/auth/logout',
      operationId: 'logout',
      summary: 'Logout',
      responses: { 204: null },
      permission: 'authenticated',
      handler: logout(deps, sessions),
    }),
  ];
}
