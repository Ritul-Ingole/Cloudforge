import { AppError } from '@cloudforge/core';

/**
 * The one builder for AI errors that tell the client when to retry. The error middleware sets the `Retry-After` header
 * from `details[].meta.retryAfterSeconds` when no header is set yet (apps/api/src/middleware/errors.ts).
 */
export function retryAfterError(args: {
  code: 'AI_BUDGET_EXCEEDED' | 'AI_PROVIDER_UNAVAILABLE';
  message: string;
  path: string;
  detailCode: string;
  detailMessage: string;
  retryAfterSeconds: number;
}): AppError {
  return new AppError(args.code, args.message, {
    details: [
      {
        path: args.path,
        code: args.detailCode,
        message: args.detailMessage,
        meta: { retryAfterSeconds: args.retryAfterSeconds },
      },
    ],
  });
}
