import { CloudForgeApiError } from './errors.js';

export const MAX_RETRIES = 3;
export const MAX_DELAY_MS = 10_000;
const BASE_DELAY_MS = 500;
const RETRY_STATUSES = new Set([429, 503]);

export type RetryOptions = {
  fetch: typeof fetch;
  /** Waits `ms` milliseconds. Replaceable in tests. */
  sleep?: (ms: number) => Promise<void>;
  /** A number in [0, 1). Replaceable in tests. */
  random?: () => number;
};

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** `Retry-After` in whole or decimal seconds; an HTTP-date or junk value gives undefined. */
function retryAfterMs(response: Response): number | undefined {
  const raw = response.headers.get('retry-after')?.trim();
  if (raw === undefined || !/^\d+(\.\d+)?$/.test(raw)) return undefined;
  return Number(raw) * 1000;
}

/**
 * The delay before retry number `attempt` (0 based): `Retry-After` when present, else 500 ms * 2^attempt with full
 * jitter. Both are capped at 10 s.
 */
export function retryDelayMs(attempt: number, response: Response | undefined, random: () => number): number {
  const fromHeader = response === undefined ? undefined : retryAfterMs(response);
  if (fromHeader !== undefined) return Math.min(fromHeader, MAX_DELAY_MS);
  return Math.min(random() * BASE_DELAY_MS * 2 ** attempt, MAX_DELAY_MS);
}

/**
 * Wraps `fetch`: retries 429, 503 and network errors up to 3 times and resends the identical request (so the same
 * Idempotency-Key). Other statuses, including 422, return at once. After the last retry a network error becomes
 * `CloudForgeApiError` (status 0, `NETWORK_ERROR`); a 429 or 503 is returned for normal error mapping.
 *
 * @see docs/specs/INTEGRATION.md#3-typescript-sdk-cloudforgesdk
 */
export function createRetryingFetch(opts: RetryOptions): typeof fetch {
  const sleep = opts.sleep ?? defaultSleep;
  const random = opts.random ?? Math.random;
  return async (input, init) => {
    const request = new Request(input, init);
    for (let attempt = 0; ; attempt += 1) {
      let response: Response | undefined;
      try {
        response = await opts.fetch(request.clone());
      } catch {
        if (attempt >= MAX_RETRIES) {
          throw new CloudForgeApiError({
            status: 0,
            code: 'NETWORK_ERROR',
            message: 'The request could not be sent or no answer arrived',
            requestId: '',
          });
        }
      }
      if (response !== undefined) {
        if (!RETRY_STATUSES.has(response.status) || attempt >= MAX_RETRIES) return response;
        // Frees the connection; the answer is not needed.
        response.body?.cancel().catch(() => undefined);
      }
      await sleep(retryDelayMs(attempt, response, random));
    }
  };
}
