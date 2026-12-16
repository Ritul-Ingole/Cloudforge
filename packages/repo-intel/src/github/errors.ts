export type GithubErrorCode = 'GITHUB_UNAVAILABLE' | 'GITHUB_RATE_LIMITED' | 'NOT_FOUND';

const MESSAGES: Record<GithubErrorCode, string> = {
  GITHUB_UNAVAILABLE: 'GitHub is unavailable.',
  GITHUB_RATE_LIMITED: 'GitHub rate limit reached.',
  NOT_FOUND: 'Not found on GitHub.',
};

/**
 * Error from the GitHub client. The message is fixed text and no cause is attached, so an error
 * can never carry a token, a header or a response body.
 */
export class GithubError extends Error {
  readonly code: GithubErrorCode;
  readonly status: number | null;

  constructor(code: GithubErrorCode, status: number | null = null) {
    super(MESSAGES[code]);
    this.name = 'GithubError';
    this.code = code;
    this.status = status;
  }
}

type HeaderBag = Record<string, unknown> | Headers | undefined;

function header(headers: HeaderBag, name: string): string | null {
  if (headers === undefined) return null;
  if (headers instanceof Headers) return headers.get(name);
  const value = headers[name] ?? headers[name.toLowerCase()];
  return typeof value === 'string' || typeof value === 'number' ? String(value) : null;
}

/**
 * Maps an HTTP status (and rate-limit headers) to a client error.
 * 404 is NOT_FOUND; 429, or 403 with `x-ratelimit-remaining: 0` or `retry-after`, is
 * GITHUB_RATE_LIMITED; everything else is GITHUB_UNAVAILABLE.
 */
export function errorForStatus(status: number, headers?: HeaderBag): GithubError {
  if (status === 404) return new GithubError('NOT_FOUND', status);
  const limited =
    status === 429 ||
    (status === 403 &&
      (header(headers, 'x-ratelimit-remaining') === '0' || header(headers, 'retry-after') !== null));
  return new GithubError(limited ? 'GITHUB_RATE_LIMITED' : 'GITHUB_UNAVAILABLE', status);
}

/** Maps anything thrown by Octokit, fetch or auth to a GithubError. Network errors and timeouts are UNAVAILABLE. */
export function toGithubError(err: unknown): GithubError {
  if (err instanceof GithubError) return err;
  if (typeof err === 'object' && err !== null) {
    const { status, response } = err as {
      status?: unknown;
      response?: { headers?: Record<string, unknown> };
    };
    if (typeof status === 'number') return errorForStatus(status, response?.headers);
  }
  return new GithubError('GITHUB_UNAVAILABLE');
}
