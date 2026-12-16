import { ErrorEnvelopeSchema } from '@cloudforge/contracts';
import { AppError, canonicalJson, sha256Hex } from '@cloudforge/core';
import { NIL_ORG_ID } from '@cloudforge/db';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { getContext } from '../context.js';
import type { ApiDeps } from '../deps.js';

const KEY_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;
const DAY_MS = 86_400_000;
const SHOWN_ONCE = '[shown-once]';
const STORED_HEADERS = ['Location', 'ETag'] as const;

/** What is kept for a replay: the status lives in its own column; headers and body are stored here. */
const StoredResponseSchema = z.object({
  headers: z.record(z.string(), z.string()),
  body: z.unknown(),
});

export type IdempotentRouteInfo = { shownOnce?: readonly string[] | undefined };

export type IdempotencyRunner = {
  /**
   * Runs `execute` once per `Idempotency-Key`. Called by `mountRoutes` after authentication,
   * authorization and validation, so a caller who may no longer act never gets a stored response.
   */
  run(req: Request, res: Response, route: IdempotentRouteInfo, execute: () => Promise<void>): Promise<void>;
};

/** Replaces the values at the given dotted paths in a copy of `body` with `[shown-once]`. */
function redact(body: unknown, paths: readonly string[]): unknown {
  if (paths.length === 0 || typeof body !== 'object' || body === null) return body;
  const copy = structuredClone(body) as Record<string, unknown>;
  for (const path of paths) {
    const parts = path.split('.');
    let node: unknown = copy;
    for (const part of parts.slice(0, -1)) {
      node = typeof node === 'object' && node !== null ? (node as Record<string, unknown>)[part] : undefined;
    }
    const leaf = parts.at(-1);
    if (leaf !== undefined && typeof node === 'object' && node !== null && leaf in node) {
      (node as Record<string, unknown>)[leaf] = SHOWN_ONCE;
    }
  }
  return copy;
}

function parseJsonBody(res: Response, chunk: unknown): unknown {
  const type = res.getHeader('content-type');
  if (typeof type !== 'string' || !type.includes('json')) return null;
  const text = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : '';
  if (text === '') return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/**
 * `Idempotency-Key` support for routes declared `idempotent: true`: the first request records
 * `in_progress` with one atomic insert, executes, and stores its response (2xx and 4xx) before the
 * response is sent; a 5xx deletes the record. A repeat with the same fingerprint replays the stored
 * response, a repeat with another fingerprint is `422 IDEMPOTENCY_KEY_REUSED`, and a repeat while
 * the first is still running is `409 IDEMPOTENCY_IN_PROGRESS`.
 *
 * @see docs/specs/API.md#12-idempotency
 */
export function idempotency(deps: ApiDeps): IdempotencyRunner {
  const { clock, logger } = deps;

  return {
    async run(req, res, route, execute) {
      const key = req.get('idempotency-key');
      if (key === undefined) return execute();
      if (!KEY_PATTERN.test(key)) {
        throw new AppError('VALIDATION_FAILED', 'The request is invalid.', {
          details: [
            {
              code: 'invalid_idempotency_key',
              message: 'Idempotency-Key must be 1 to 100 characters of A-Z, a-z, 0-9, _ or -.',
            },
          ],
        });
      }

      const ctx = getContext(req);
      const { principal } = ctx;
      if (principal.kind === 'anonymous')
        throw new AppError('UNAUTHENTICATED', 'Authentication is required.');
      const principalKey =
        principal.kind === 'user' ? `user:${principal.userId}` : `api_key:${principal.apiKeyId}`;
      const method = req.method.toUpperCase();
      const path = (req.originalUrl.split('?')[0] ?? '').slice(0, 300);
      const body: unknown = req.body === undefined ? null : req.body;
      const fingerprint = sha256Hex(`${method} ${path}\n${canonicalJson(body)}`);

      const scoped = deps.db.forOrg(ctx.org?.id ?? NIL_ORG_ID).idempotency;
      const now = clock.now();
      const begin = () =>
        scoped.begin({
          principalKey,
          key,
          method,
          path,
          fingerprint,
          expiresAt: new Date(now.getTime() + DAY_MS),
        });
      let started = await begin();
      if (!started.created && started.record.expiresAt <= now) {
        await scoped.deleteIfExpired(started.record.id, now);
        started = await begin();
      }
      const { record } = started;

      if (!started.created) {
        if (record.fingerprint !== fingerprint) {
          throw new AppError(
            'IDEMPOTENCY_KEY_REUSED',
            'This Idempotency-Key was already used with a different request.',
          );
        }
        if (record.status === 'in_progress') {
          res.setHeader('Retry-After', '1');
          throw new AppError(
            'IDEMPOTENCY_IN_PROGRESS',
            'A request with this Idempotency-Key is still running.',
          );
        }
        replay(res, ctx.requestId, record.responseStatus, record.responseBody);
        return;
      }

      // First request: store the result before the response leaves, so an immediate retry replays it.
      const originalEnd = res.end.bind(res) as (...args: unknown[]) => Response;
      let ended = false;
      res.end = ((...args: unknown[]) => {
        if (ended) return originalEnd(...args);
        ended = true;
        const send = () => originalEnd(...args);
        void persist(args[0]).then(send, send);
        return res;
      }) as typeof res.end;

      async function persist(chunk: unknown): Promise<void> {
        try {
          if (res.statusCode >= 500) {
            await scoped.remove(record.id);
            return;
          }
          const headers: Record<string, string> = {};
          for (const name of STORED_HEADERS) {
            const value = res.getHeader(name);
            if (typeof value === 'string') headers[name] = value;
          }
          const stored = { headers, body: redact(parseJsonBody(res, chunk), route.shownOnce ?? []) };
          await scoped.complete(record.id, res.statusCode, stored);
        } catch (err) {
          // Never log the error object: a database error can quote the stored response.
          logger.error(
            { requestId: ctx.requestId, errorName: err instanceof Error ? err.name : 'unknown' },
            'idempotency record could not be stored',
          );
          try {
            await scoped.remove(record.id);
          } catch {
            // The record then stays in_progress until it expires; the response is still sent.
          }
        }
      }

      await execute();
    },
  };
}

function replay(res: Response, requestId: string, status: number | null, raw: unknown): void {
  const stored = StoredResponseSchema.safeParse(raw);
  if (!stored.success || status === null) {
    throw new AppError('INTERNAL', 'The stored response is unreadable.');
  }
  res.setHeader('Idempotent-Replayed', 'true');
  for (const name of STORED_HEADERS) {
    const value = stored.data.headers[name];
    if (value !== undefined) res.setHeader(name, value);
  }
  let { body } = stored.data;
  if (status >= 400) {
    // The replay is a new request: keep `error.requestId` equal to its `X-Request-Id`.
    const envelope = ErrorEnvelopeSchema.safeParse(body);
    if (envelope.success) body = { error: { ...envelope.data.error, requestId } };
  }
  if (body === null || body === undefined) {
    res.status(status).end();
    return;
  }
  res.status(status).json(body);
}
