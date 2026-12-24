/**
 * The error every failed SDK call throws. `status` is the HTTP status, or 0 when there was no HTTP
 * answer (`NETWORK_ERROR`, `CLIENT_TIMEOUT`). The message never contains the API key.
 *
 * @see docs/specs/INTEGRATION.md#3-typescript-sdk-cloudforgesdk
 */
export class CloudForgeApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string;
  readonly details?: unknown[];

  constructor(init: {
    status: number;
    code: string;
    message: string;
    requestId: string;
    details?: unknown[];
  }) {
    super(init.message);
    this.name = 'CloudForgeApiError';
    this.status = init.status;
    this.code = init.code;
    this.requestId = init.requestId;
    if (init.details !== undefined) this.details = init.details;
  }
}

type Envelope = { error: { code: string; message: string; requestId: string; details?: unknown[] } };

function isEnvelope(body: unknown): body is Envelope {
  if (typeof body !== 'object' || body === null || !('error' in body)) return false;
  const e = body.error;
  if (typeof e !== 'object' || e === null) return false;
  const o = e as Record<string, unknown>;
  return (
    typeof o['code'] === 'string' && typeof o['message'] === 'string' && typeof o['requestId'] === 'string'
  );
}

/** Builds the error for a non-2xx answer. A body that is not the error envelope (for example proxy HTML) gives `HTTP_<status>`. */
export function errorFromResponse(response: Response, body: unknown): CloudForgeApiError {
  if (isEnvelope(body)) {
    const { code, message, requestId, details } = body.error;
    return new CloudForgeApiError({
      status: response.status,
      code,
      message,
      requestId,
      ...(Array.isArray(details) ? { details } : {}),
    });
  }
  return new CloudForgeApiError({
    status: response.status,
    code: `HTTP_${String(response.status)}`,
    message: `Request failed with HTTP ${String(response.status)}`,
    requestId: response.headers.get('x-request-id') ?? '',
  });
}
