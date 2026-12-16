import express from 'express';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { AppError } from '@cloudforge/core';

/** The one route whose body is captured as raw bytes (the HMAC covers the exact bytes). */
export const GITHUB_WEBHOOK_PATH = '/v1/webhooks/github';
const GITHUB_WEBHOOK_BODY_LIMIT = '1mb';

/** Exact match on method and path; a prefix, a trailing slash or another case does not count. */
function isGithubWebhook(req: Request): boolean {
  return req.method === 'POST' && req.path === GITHUB_WEBHOOK_PATH;
}

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function hasBody(req: Request): boolean {
  const length = req.get('content-length');
  return req.get('transfer-encoding') !== undefined || (length !== undefined && length !== '0');
}

/**
 * Rejects unsafe requests whose body is not `application/json` with `415`. It runs before the JSON
 * parser because the parser silently skips other content types.
 *
 * @see docs/specs/API.md#1-conventions
 */
export function requireJsonBody(): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (UNSAFE_METHODS.has(req.method) && hasBody(req) && req.is('application/json') === false) {
      next(new AppError('UNSUPPORTED_MEDIA_TYPE', 'Request bodies must be application/json.'));
      return;
    }
    next();
  };
}

/** Strict JSON parser limited to 256 KiB. Errors are mapped by the error handler. */
export function jsonParser(): RequestHandler {
  const parse: RequestHandler = express.json({ limit: '256kb', strict: true, type: 'application/json' });
  const handler: RequestHandler = (req, res, next) => {
    if (isGithubWebhook(req)) next();
    else parse(req, res, next);
  };
  return handler;
}

/**
 * Captures the raw body (up to 1 MiB) of `POST /v1/webhooks/github` as a Buffer, and only there.
 * Mount it before {@link jsonParser}. Other content types are left unparsed.
 */
export function githubWebhookRawBody(): RequestHandler {
  const capture: RequestHandler = express.raw({ type: 'application/json', limit: GITHUB_WEBHOOK_BODY_LIMIT });
  const handler: RequestHandler = (req, res, next) => {
    if (!isGithubWebhook(req)) {
      next();
      return;
    }
    capture(req, res, (err?: unknown) => {
      if ((err as { type?: unknown } | undefined)?.type === 'entity.too.large') {
        next(new AppError('PAYLOAD_TOO_LARGE', 'The request body exceeds 1 MiB.'));
      } else {
        next(err);
      }
    });
  };
  return handler;
}
