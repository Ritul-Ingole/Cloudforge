import type { Logger } from '@cloudforge/core';
import type { Request, RequestHandler } from 'express';
import { pinoHttp } from 'pino-http';
import { getContext } from '../context.js';

/** Route pattern (`/v1/orgs/:orgId`) when a route matched, else `null`. Never the raw URL or query. */
function routePattern(req: Request): string | null {
  const route: unknown = req.route;
  if (typeof route === 'object' && route !== null && 'path' in route && typeof route.path === 'string') {
    return `${req.baseUrl}${route.path}`;
  }
  return null;
}

/**
 * One structured JSON line per request with `requestId`, method, route pattern, status and duration.
 * Bodies, headers, cookies and query strings are never logged.
 *
 * @see docs/operations/OBSERVABILITY.md#1-logs
 */
export function requestLogging(logger: Logger): RequestHandler {
  return pinoHttp({
    logger,
    genReqId: (req) => getContext(req as Request).requestId,
    // Stable per request: pino-http calls this at start and at finish and adds the keys only once.
    customProps: (req) => {
      const ctx = getContext(req as Request);
      return { requestId: ctx.requestId, correlationId: ctx.correlationId };
    },
    // The route is known only after routing, so it is added to the completion record.
    customSuccessObject: (req, _res, val: object) => ({ ...val, route: routePattern(req as Request) }),
    customErrorObject: (req, _res, _err, val: object) => ({ ...val, route: routePattern(req as Request) }),
    serializers: {
      req: (req: { method?: unknown }) => ({ method: req.method }),
      res: (res: { statusCode?: unknown }) => ({ statusCode: res.statusCode }),
    },
    customSuccessMessage: () => 'request completed',
    customErrorMessage: () => 'request failed',
  });
}
