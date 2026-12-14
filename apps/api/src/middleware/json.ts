import express from 'express';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { AppError } from '@cloudforge/core';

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
  return express.json({ limit: '256kb', strict: true, type: 'application/json' });
}
