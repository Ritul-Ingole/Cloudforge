import { describe, expect, it } from 'vitest';
import { AppError, isAppError } from '../src/errors.js';

describe('AppError', () => {
  it('carries code and message, with empty details and no status by default', () => {
    const e = new AppError('NOT_FOUND', 'Missing');
    expect(e).toBeInstanceOf(Error);
    expect(e.name).toBe('AppError');
    expect(e.code).toBe('NOT_FOUND');
    expect(e.message).toBe('Missing');
    expect(e.details).toEqual([]);
    expect(e.httpStatus).toBeUndefined();
    expect(e.cause).toBeUndefined();
  });

  it('keeps details, cause and httpStatus', () => {
    const cause = new Error('db down');
    const details = [
      { path: '/a', code: 'bad', message: 'Bad value', meta: { max: 3, ok: false, who: null } },
    ];
    const e = new AppError('VALIDATION_FAILED', 'Invalid', { details, cause, httpStatus: 422 });
    expect(e.details).toEqual(details);
    expect(e.cause).toBe(cause);
    expect(e.httpStatus).toBe(422);
  });
});

describe('isAppError', () => {
  it('is true only for AppError instances', () => {
    expect(isAppError(new AppError('INTERNAL', 'x'))).toBe(true);
    expect(isAppError(new Error('x'))).toBe(false);
    expect(isAppError({ code: 'INTERNAL', message: 'x' })).toBe(false);
    expect(isAppError(null)).toBe(false);
    expect(isAppError('INTERNAL')).toBe(false);
  });
});
