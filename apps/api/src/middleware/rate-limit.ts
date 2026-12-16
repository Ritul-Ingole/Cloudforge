import { AppError } from '@cloudforge/core';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { getContext } from '../context.js';
import type { ApiDeps } from '../deps.js';

export type RateLimitClass = 'auth' | 'webhook' | 'session' | 'key' | 'none';

const WINDOW_MS = 60_000;

/** Limits per minute from API section 13, before the `RATE_LIMIT_MULTIPLIER`. */
const LIMITS = { auth: 10, webhook: 600, session: 300, key: 120 } as const;

/**
 * Requests of the auth class (10 per minute per client IP). Every route declared with
 * `rateLimit: 'auth'` must match one of these entries and the other way round (checked by a test).
 */
export const AUTH_CLASS = [
  { method: 'POST', path: '/v1/auth/dev-login' },
  { method: 'GET', prefix: '/v1/auth/github/' },
  { method: 'POST', path: '/v1/invitations/accept' },
] as const;

const WEBHOOK = { method: 'POST', path: '/v1/webhooks/github' } as const;

/**
 * Picks the limit class from method, path and principal kind. Auth and webhook classes depend on the
 * request only; other requests are limited per user (sessions) or per key. Anonymous requests to
 * other paths (health, meta) are not limited.
 *
 * @see docs/specs/API.md#13-rate-limits
 */
export function classifyRequest(
  method: string,
  path: string,
  principalKind: 'user' | 'api_key' | 'anonymous',
): RateLimitClass {
  const upper = method.toUpperCase();
  for (const entry of AUTH_CLASS) {
    if (entry.method !== upper) continue;
    if ('path' in entry ? entry.path === path : path.startsWith(entry.prefix)) return 'auth';
  }
  if (upper === WEBHOOK.method && path === WEBHOOK.path) return 'webhook';
  if (principalKind === 'user') return 'session';
  if (principalKind === 'api_key') return 'key';
  return 'none';
}

/**
 * Per-instance, in-memory rate limiting (draft-7 headers). The stores are created here, so every app
 * instance has its own counters. Keys: user ID, API key ID, `req.ip` (the forwarded-for header is
 * never read) and one global key for webhooks.
 *
 * @see docs/specs/API.md#13-rate-limits
 */
export function createRateLimit(deps: ApiDeps): RequestHandler {
  if (!deps.config.rateLimit.enabled) {
    return (_req: Request, _res: Response, next: NextFunction) => {
      next();
    };
  }
  const { multiplier } = deps.config.rateLimit;

  const limiter = (limit: number, keyOf: (req: Request) => string): RequestHandler =>
    rateLimit({
      windowMs: WINDOW_MS,
      limit: Math.ceil(limit * multiplier),
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      keyGenerator: keyOf,
      handler: (_req, _res, next) => {
        next(new AppError('RATE_LIMITED', 'Too many requests. Try again later.'));
      },
    });

  const principalKey = (req: Request): string => {
    const { principal } = getContext(req);
    if (principal.kind === 'user') return `user:${principal.userId}`;
    if (principal.kind === 'api_key') return `key:${principal.apiKeyId}`;
    return 'anonymous';
  };

  const limiters: Record<Exclude<RateLimitClass, 'none'>, RequestHandler> = {
    auth: limiter(LIMITS.auth, (req) => ipKeyGenerator(req.ip ?? 'unknown')),
    webhook: limiter(LIMITS.webhook, () => 'webhook'),
    session: limiter(LIMITS.session, principalKey),
    key: limiter(LIMITS.key, principalKey),
  };

  return (req: Request, res: Response, next: NextFunction) => {
    const kind = getContext(req).principal.kind;
    const cls = classifyRequest(req.method, req.path, kind);
    if (cls === 'none') {
      next();
      return;
    }
    limiters[cls](req, res, next);
  };
}
