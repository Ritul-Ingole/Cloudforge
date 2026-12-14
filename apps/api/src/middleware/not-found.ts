import { AppError } from '@cloudforge/core';
import type { NextFunction, Request, RequestHandler, Response } from 'express';

/** Unknown routes become `404 NOT_FOUND` in the error envelope. */
export function notFound(): RequestHandler {
  return (_req: Request, _res: Response, next: NextFunction) => {
    next(new AppError('NOT_FOUND', 'Resource not found.'));
  };
}
