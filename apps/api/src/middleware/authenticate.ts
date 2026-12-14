import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { getContext } from '../context.js';

/**
 * Resolves the principal. Until sessions (CF-018) and API keys (CF-021) exist, every request is
 * anonymous.
 *
 * @see docs/specs/AUTH_AND_TENANCY.md#1-request-context
 */
export function authenticate(): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    getContext(req).principal = { kind: 'anonymous' };
    next();
  };
}
