import { ApiError } from '@cloudforge/api-client';

export type ErrorKind =
  | 'unauthenticated'
  | 'forbidden'
  | 'not-found'
  | 'conflict'
  | 'rate-limited'
  | 'validation'
  | 'server'
  | 'network'
  | 'unknown';

export type ErrorView = {
  kind: ErrorKind;
  title: string;
  message: string;
  requestId: string | null;
  retryable: boolean;
};

/**
 * Turns any thrown value into text for the user, following FRONTEND.md section 9. The request ID is
 * included whenever the API sent one so it can be quoted in a support request.
 */
export function describeError(error: unknown): ErrorView {
  if (!(error instanceof ApiError)) {
    return {
      kind: 'unknown',
      title: 'Something went wrong',
      message: 'An unexpected error occurred.',
      requestId: null,
      retryable: true,
    };
  }
  const { status, requestId } = error;
  if (status === 0) {
    return {
      kind: 'network',
      title: 'Cannot reach the server',
      message: 'Check your connection and that the API is running, then try again.',
      requestId,
      retryable: true,
    };
  }
  if (status === 401) {
    return {
      kind: 'unauthenticated',
      title: 'Sign in required',
      message: 'Your session is missing or has expired.',
      requestId,
      retryable: false,
    };
  }
  if (status === 403) {
    return {
      kind: 'forbidden',
      title: 'Access denied',
      message: "You don't have permission to do this.",
      requestId,
      retryable: false,
    };
  }
  if (status === 404) {
    return { kind: 'not-found', title: 'Not found', message: error.message, requestId, retryable: false };
  }
  if (status === 409) {
    const stale = error.code === 'VERSION_CONFLICT';
    return {
      kind: 'conflict',
      title: stale ? 'This was changed by someone else' : 'Conflict',
      message: stale ? 'Reload to see the latest version.' : error.message,
      requestId,
      retryable: false,
    };
  }
  if (status === 429) {
    return {
      kind: 'rate-limited',
      title: 'Too many requests',
      message: 'Too many requests. Try again in a minute.',
      requestId,
      retryable: true,
    };
  }
  if (status === 400 || status === 422) {
    return {
      kind: 'validation',
      title: 'Invalid request',
      message: error.message,
      requestId,
      retryable: false,
    };
  }
  if (status >= 500) {
    return {
      kind: 'server',
      title: 'Server error',
      message: 'The server could not complete the request.',
      requestId,
      retryable: true,
    };
  }
  return { kind: 'unknown', title: 'Request failed', message: error.message, requestId, retryable: false };
}

/** True when the API answered 401 (no session or an expired one). */
export function isUnauthenticated(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401;
}

/** TanStack Query retry rule: server errors only, at most twice (FRONTEND.md section 4). */
export function shouldRetry(count: number, error: unknown): boolean {
  return error instanceof ApiError && error.status >= 500 && count < 2;
}
