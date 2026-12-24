import { CloudForgeApiError } from './errors.js';

/** Operation statuses that never change again. `retry_wait` and `cancel_requested` are not terminal. */
export const TERMINAL_OPERATION_STATUSES: readonly string[] = [
  'succeeded',
  'failed',
  'cancelled',
  'outcome_unknown',
];

export const DEFAULT_POLL_MS = 2_000;
export const DEFAULT_TIMEOUT_MS = 600_000;

/**
 * Calls `get` every `pollMs` until the operation reaches a terminal status. After `timeoutMs` it throws
 * `CloudForgeApiError` with status 0 and code `CLIENT_TIMEOUT`.
 *
 * @see docs/specs/INTEGRATION.md#3-typescript-sdk-cloudforgesdk
 */
export async function pollUntilTerminal<T extends { id: string; status: string }>(
  get: () => Promise<T>,
  opts: { timeoutMs?: number; pollMs?: number } = {},
): Promise<T> {
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
  const deadline = Date.now() + (opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  for (;;) {
    const op = await get();
    if (TERMINAL_OPERATION_STATUSES.includes(op.status)) return op;
    if (Date.now() + pollMs > deadline) {
      throw new CloudForgeApiError({
        status: 0,
        code: 'CLIENT_TIMEOUT',
        message: `Operation ${op.id} did not finish in time (last status: ${op.status})`,
        requestId: '',
      });
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, pollMs);
    });
  }
}
