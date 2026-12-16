import { describe, expect, it } from 'vitest';
import { ApiError, errorFromResponse, invalidResponseError, networkError } from '../src/index.js';

describe('errors', () => {
  it('creates an ApiError with safe defaults', () => {
    const error = new ApiError({ status: 400, code: 'VALIDATION_FAILED', message: 'Bad.' });
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('ApiError');
    expect(error.requestId).toBeNull();
    expect(error.details).toEqual([]);
  });

  it('rejects an envelope with an unknown code (falls back to UNKNOWN)', () => {
    const body = {
      error: { code: 'NOT_A_CODE', message: 'm', requestId: '0193f6a2-7c1e-7b11-9d7e-aaaaaaaaaaaa' },
    };
    expect(errorFromResponse(500, body, new Headers()).code).toBe('UNKNOWN');
  });

  it('provides the network and invalid-response errors', () => {
    expect(networkError()).toMatchObject({ status: 0, code: 'NETWORK' });
    expect(invalidResponseError('r1')).toMatchObject({ code: 'INVALID_RESPONSE', requestId: 'r1' });
  });
});
