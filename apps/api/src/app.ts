import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import type { ApiDeps } from './deps.js';
import { mountRoutes } from './http/route.js';
import type { RouteDef } from './http/route.js';
import { authenticate } from './middleware/authenticate.js';
import { errorHandler } from './middleware/errors.js';
import { jsonParser, requireJsonBody } from './middleware/json.js';
import { requestLogging } from './middleware/logging.js';
import { notFound } from './middleware/not-found.js';
import { resolveOrg } from './middleware/org.js';
import { requestId } from './middleware/request-id.js';
import { metaRoutes } from './modules/meta/routes.js';

const CORS_ALLOWED_HEADERS = [
  'Content-Type',
  'X-CSRF-Token',
  'Idempotency-Key',
  'If-Match',
  'X-Request-Id',
  'X-Correlation-Id',
  'Last-Event-ID',
];
const CORS_EXPOSED_HEADERS = [
  'X-Request-Id',
  'ETag',
  'Location',
  'Idempotent-Replayed',
  'Retry-After',
  'RateLimit-Limit',
  'RateLimit-Remaining',
  'RateLimit-Reset',
];

/**
 * Builds the Express app. Pure factory used by `main.ts` and tests. Middleware order follows
 * AUTH_AND_TENANCY section 1; `csrf` (CF-018) and `rateLimit` (CF-021) slot in after `authenticate`.
 * `extraRoutes` lets tests mount routes before the not-found and error handlers.
 *
 * @see docs/specs/AUTH_AND_TENANCY.md#1-request-context
 */
export function buildApp(
  deps: ApiDeps,
  opts: { extraRoutes?: RouteDef<unknown, unknown>[] } = {},
): express.Express {
  const app = express();
  app.disable('x-powered-by');

  app.use(requestId(deps.ids));
  app.use(requestLogging(deps.logger));
  app.use(helmet());
  app.use(
    cors({
      origin: deps.config.http.webOrigin,
      credentials: true,
      allowedHeaders: CORS_ALLOWED_HEADERS,
      exposedHeaders: CORS_EXPOSED_HEADERS,
    }),
  );
  app.use(requireJsonBody());
  app.use(jsonParser());
  app.use(authenticate());

  const router = express.Router();
  router.use('/v1/orgs/:orgId', resolveOrg());
  mountRoutes(router, [...metaRoutes(deps), ...(opts.extraRoutes ?? [])]);
  app.use(router);

  app.use(notFound());
  app.use(errorHandler(deps.logger));
  return app;
}
