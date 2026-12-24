import { isAppError } from '@cloudforge/core';
import type { AppErrorDetail, Logger } from '@cloudforge/core';
import { ERROR_CODES } from '@cloudforge/contracts';
import type { ErrorCode, ErrorEnvelope } from '@cloudforge/contracts';
import type { ErrorRequestHandler, NextFunction, Request, Response } from 'express';
import { getContext } from '../context.js';

type Mapped = { code: ErrorCode; message: string; details: AppErrorDetail[] };

function isCatalogCode(code: string): code is ErrorCode {
  return Object.hasOwn(ERROR_CODES, code);
}

/** body-parser marks its errors with a `type` string. */
function bodyParserType(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'type' in err && typeof err.type === 'string')
    return err.type;
  return undefined;
}

const INTERNAL: Mapped = { code: 'INTERNAL', message: 'An unexpected error occurred.', details: [] };

function mapError(err: unknown): Mapped {
  if (isAppError(err)) {
    return isCatalogCode(err.code)
      ? { code: err.code, message: err.message, details: err.details }
      : INTERNAL;
  }
  switch (bodyParserType(err)) {
    case 'entity.parse.failed':
      return { code: 'MALFORMED_JSON', message: 'The request body is not valid JSON.', details: [] };
    case 'entity.too.large':
      return { code: 'PAYLOAD_TOO_LARGE', message: 'The request body exceeds 256 KiB.', details: [] };
    case 'charset.unsupported':
    case 'encoding.unsupported':
      return {
        code: 'UNSUPPORTED_MEDIA_TYPE',
        message: 'The request body encoding is not supported.',
        details: [],
      };
    default:
      return INTERNAL;
  }
}

/**
 * The single error handler: every failure becomes the error envelope with the catalog status and
 * the request ID. Unknown errors are logged with their stack and returned as `INTERNAL` without it.
 *
 * @see docs/specs/ERRORS.md#1-error-envelope
 */
export function errorHandler(logger: Logger): ErrorRequestHandler {
  return (err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const { requestId } = getContext(req);
    const mapped = mapError(err);
    const status = ERROR_CODES[mapped.code].status;
    if (status >= 500) logger.error({ err, requestId }, 'request error');
    if ((status === 429 || status === 503) && res.getHeader('Retry-After') === undefined) {
      // A detail that carries `meta.retryAfterSeconds` sets the value (AI budget and provider errors). Otherwise
      // 1 second, until a task defines another default.
      const retry = mapped.details.find((d) => typeof d.meta?.['retryAfterSeconds'] === 'number');
      res.setHeader('Retry-After', String(retry?.meta?.['retryAfterSeconds'] ?? 1));
    }
    const body: ErrorEnvelope = {
      error: {
        code: mapped.code,
        message: mapped.message,
        requestId,
        ...(mapped.details.length > 0 ? { details: mapped.details } : {}),
      },
    };
    res.status(status).json(body);
  };
}
