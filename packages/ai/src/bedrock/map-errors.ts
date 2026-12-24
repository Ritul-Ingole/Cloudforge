import { AiProviderError } from '../errors.js';
import type { AiProviderErrorCode } from '../errors.js';

/**
 * Maps an AWS SDK failure to an `AiProviderError` (AI.md section 3). The SDK message is never copied and the SDK error
 * is never attached as a cause: it can carry a role ARN, an account id or request text. The mapped error has a fixed
 * message per code and three safe fields: the error name, the HTTP status and the request id.
 *
 * `ValidationException` maps to `unavailable` (AI.md section 3: the model may not support forced tool choice). The task
 * text says `invalid_response`; the specification outranks it.
 */

const BY_NAME: Readonly<Record<string, AiProviderErrorCode>> = {
  ThrottlingException: 'throttled',
  ServiceQuotaExceededException: 'throttled',
  ModelNotReadyException: 'throttled',
  ModelTimeoutException: 'timeout',
  TimeoutError: 'timeout',
  AbortError: 'timeout',
  AccessDeniedException: 'auth',
  UnrecognizedClientException: 'auth',
  ExpiredTokenException: 'auth',
  CredentialsProviderError: 'auth',
  TokenProviderError: 'auth',
  ValidationException: 'unavailable',
  ServiceUnavailableException: 'unavailable',
  InternalServerException: 'unavailable',
  ResourceNotFoundException: 'unavailable',
  ModelErrorException: 'unavailable',
};

const MESSAGES: Readonly<Record<AiProviderErrorCode, string>> = {
  throttled: 'The model provider throttled the request.',
  timeout: 'The model provider call timed out.',
  auth: 'The model provider rejected the credentials.',
  unavailable: 'The model provider is not available.',
  invalid_response: 'The model provider returned a response without the expected tool call.',
};

/** An `AiProviderError` that also carries the safe fields of the SDK error. */
export class BedrockProviderError extends AiProviderError {
  readonly sdkName: string;
  readonly httpStatus: number | null;
  readonly requestId: string | null;

  constructor(
    code: AiProviderErrorCode,
    safe: { sdkName: string; httpStatus: number | null; requestId: string | null },
  ) {
    super(code, MESSAGES[code]);
    this.name = 'BedrockProviderError';
    this.sdkName = safe.sdkName;
    this.httpStatus = safe.httpStatus;
    this.requestId = safe.requestId;
  }
}

/** The fixed error for a response that has no usable tool call. */
export function invalidResponse(): BedrockProviderError {
  return new BedrockProviderError('invalid_response', { sdkName: 'none', httpStatus: null, requestId: null });
}

const SAFE_NAME = /^[A-Za-z][A-Za-z0-9_.]{0,79}$/;
const SAFE_REQUEST_ID = /^[A-Za-z0-9-]{1,128}$/;

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined;
}

export function mapBedrockError(err: unknown): BedrockProviderError {
  const rawName = field(err, 'name');
  const sdkName = typeof rawName === 'string' && SAFE_NAME.test(rawName) ? rawName : 'Unknown';
  const meta = field(err, '$metadata');
  const status = field(meta, 'httpStatusCode');
  const requestId = field(meta, 'requestId');
  const code: AiProviderErrorCode = Object.hasOwn(BY_NAME, sdkName)
    ? (BY_NAME[sdkName] ?? 'unavailable')
    : 'unavailable';
  return new BedrockProviderError(code, {
    sdkName,
    httpStatus: typeof status === 'number' ? status : null,
    requestId: typeof requestId === 'string' && SAFE_REQUEST_ID.test(requestId) ? requestId : null,
  });
}
