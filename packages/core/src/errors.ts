/** Structured detail attached to an {@link AppError}. */
export type AppErrorDetail = {
  path?: string;
  code: string;
  message: string;
  meta?: Record<string, string | number | boolean | null>;
};

/**
 * Application error with a catalog code, a safe client-facing message and optional details.
 * The `cause` is kept for server-side diagnosis and is never serialized to clients.
 *
 * @see docs/architecture/MODULES.md#51-errors
 */
export class AppError extends Error {
  readonly code: string;
  readonly details: AppErrorDetail[];
  readonly httpStatus: number | undefined;

  constructor(
    code: string,
    message: string,
    opts?: { details?: AppErrorDetail[]; cause?: unknown; httpStatus?: number },
  ) {
    super(message, opts?.cause === undefined ? undefined : { cause: opts.cause });
    this.name = 'AppError';
    this.code = code;
    this.details = opts?.details ?? [];
    this.httpStatus = opts?.httpStatus;
  }
}

/** Type guard for {@link AppError}. */
export function isAppError(e: unknown): e is AppError {
  return e instanceof AppError;
}
