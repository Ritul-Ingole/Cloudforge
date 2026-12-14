import { isUuid } from '@cloudforge/core';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { setContext } from '../context.js';

function uuidHeader(req: Request, name: string): string | undefined {
  const value = req.get(name);
  return value !== undefined && isUuid(value) ? value.toLowerCase() : undefined;
}

/**
 * Accepts an inbound UUID `X-Request-Id` (else generates one), derives the correlation ID the same
 * way (default: the request ID), sets both response headers and creates `req.ctx`.
 *
 * @see docs/specs/API.md#1-conventions
 */
export function requestId(ids: { newId(): string }): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const id = uuidHeader(req, 'x-request-id') ?? ids.newId();
    const correlationId = uuidHeader(req, 'x-correlation-id') ?? id;
    res.setHeader('X-Request-Id', id);
    res.setHeader('X-Correlation-Id', correlationId);
    setContext(req, {
      requestId: id,
      correlationId,
      principal: { kind: 'anonymous' },
      ip: req.ip ?? '',
      userAgent: req.get('user-agent') ?? null,
    });
    next();
  };
}
