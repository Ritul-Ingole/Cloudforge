import { ErrorEnvelopeSchema } from '@cloudforge/contracts';

/**
 * A non-2xx response or a failed request. `status` is 0 and `code` is `NETWORK` when no response
 * arrived. `requestId` comes from the error envelope (or the `X-Request-Id` header) when present.
 *
 * @see docs/specs/FRONTEND.md#4-data-layer
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | null;
  readonly details: unknown[];

  constructor(init: {
    status: number;
    code: string;
    message: string;
    requestId?: string | null;
    details?: unknown[];
  }) {
    super(init.message);
    this.name = 'ApiError';
    this.status = init.status;
    this.code = init.code;
    this.requestId = init.requestId ?? null;
    this.details = init.details ?? [];
  }
}

/** Builds an {@link ApiError} from a failed response. Anything that is not an error envelope gets code `UNKNOWN`. */
export function errorFromResponse(status: number, body: unknown, headers: Headers): ApiError {
  const parsed = ErrorEnvelopeSchema.safeParse(body);
  if (parsed.success) {
    const { code, message, requestId, details } = parsed.data.error;
    return new ApiError({ status, code, message, requestId, details: details ?? [] });
  }
  return new ApiError({
    status,
    code: 'UNKNOWN',
    message: 'The server returned an unexpected response.',
    requestId: headers.get('x-request-id'),
  });
}

/** The error for a request that never got a response (offline, DNS, CORS, aborted). */
export function networkError(): ApiError {
  return new ApiError({ status: 0, code: 'NETWORK', message: 'Could not reach the server.' });
}

/** The error for a 2xx response whose body does not match its contract. */
export function invalidResponseError(requestId: string | null): ApiError {
  return new ApiError({
    status: 200,
    code: 'INVALID_RESPONSE',
    message: 'The server response did not match the expected format.',
    requestId,
  });
}
