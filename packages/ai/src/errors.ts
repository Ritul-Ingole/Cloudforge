/** A provider call failed. The codes are the ones AI.md section 2 lists. */
export type AiProviderErrorCode = 'timeout' | 'throttled' | 'unavailable' | 'auth' | 'invalid_response';

export class AiProviderError extends Error {
  readonly code: AiProviderErrorCode;

  constructor(code: AiProviderErrorCode, message: string, opts?: { cause?: unknown }) {
    super(message, opts?.cause === undefined ? undefined : { cause: opts.cause });
    this.name = 'AiProviderError';
    this.code = code;
  }
}

/** The AI configuration cannot produce a provider. Raised at start, never per request. */
export class AiConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AiConfigError';
  }
}
