import { metrics, startSpan } from '@cloudforge/observability';
import type { Request, RequestHandler, Response } from 'express';

const KNOWN_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

/** The route template (`/v1/orgs/:orgId/environments`) after routing, or `unmatched`. Never the raw path or query. */
export function routeLabel(req: Request): string {
  const route: unknown = req.route;
  if (typeof route === 'object' && route !== null && 'path' in route && typeof route.path === 'string') {
    return `${req.baseUrl}${route.path}`;
  }
  return 'unmatched';
}

function isEventStream(res: Response): boolean {
  const contentType = res.getHeader('content-type');
  return typeof contentType === 'string' && contentType.startsWith('text/event-stream');
}

export function statusClass(status: number): '2xx' | '3xx' | '4xx' | '5xx' {
  if (status >= 500) return '5xx';
  if (status >= 400) return '4xx';
  if (status >= 300) return '3xx';
  return '2xx';
}

/**
 * Opens the `http.server` span, runs the rest of the request inside it, and when the response finishes records
 * `cf_http_requests_total` and `cf_http_request_duration_seconds`. The route label is the Express route template read
 * after routing, `unmatched` for a request no route took; an unknown method is `OTHER`. The event stream span ends
 * when its headers are sent. The event stream is
 * counted in the request total but left out of the duration histogram, because it stays open for minutes. Spans carry
 * no query string, header, IP address or body.
 *
 * @see docs/operations/OBSERVABILITY.md#3-traces
 */
export function httpTelemetry(): RequestHandler {
  return (req, res, next) => {
    const started = performance.now();
    const method = KNOWN_METHODS.has(req.method) ? req.method : 'OTHER';
    const span = startSpan('http.server', { 'http.request.method': method }, req.get('traceparent'));
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      const route = routeLabel(req);
      const status = res.statusCode;
      span.setAttribute('http.route', route);
      span.setAttribute('http.response.status_code', status);
      if (status >= 500) span.fail();
      span.end();
      metrics.httpRequestsTotal.add(1, { route, method, status_class: statusClass(status) });
      if (!isEventStream(res)) {
        metrics.httpRequestDurationSeconds.record((performance.now() - started) / 1000, { route, method });
      }
    };
    // An event stream stays open for minutes: its span and request count end when the headers are sent.
    const writeHead = res.writeHead.bind(res);
    res.writeHead = ((...args: Parameters<typeof writeHead>) => {
      const result = writeHead(...args);
      if (isEventStream(res)) finish();
      return result;
    }) as typeof res.writeHead;
    res.on('finish', finish);
    res.on('close', finish);
    span.run(() => {
      next();
    });
  };
}
