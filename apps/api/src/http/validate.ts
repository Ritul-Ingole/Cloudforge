import { AppError, isUuid } from '@cloudforge/core';
import type { AppErrorDetail } from '@cloudforge/core';
import type { z } from 'zod';

/** JSON Pointer (RFC 6901) for a Zod issue path. */
function pointer(path: readonly PropertyKey[]): string {
  return path.map((p) => `/${String(p).replaceAll('~', '~0').replaceAll('/', '~1')}`).join('');
}

function toDetails(issues: readonly z.core.$ZodIssue[]): AppErrorDetail[] {
  return issues.flatMap((issue): AppErrorDetail[] => {
    if (issue.code === 'unrecognized_keys') {
      return issue.keys.map((key) => ({
        path: pointer([...issue.path, key]),
        code: 'unknown_field',
        message: 'Unknown field.',
      }));
    }
    return [{ path: pointer(issue.path), code: issue.code, message: issue.message }];
  });
}

/**
 * Parses `value` with a strict schema. Failures become `400 VALIDATION_FAILED`; unknown keys are
 * reported as `details[].code = "unknown_field"` with a JSON Pointer `path`.
 *
 * @see docs/specs/API.md#1-conventions
 */
export function validate<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new AppError('VALIDATION_FAILED', 'The request is invalid.', {
      details: toDetails(result.error.issues),
    });
  }
  return result.data;
}

/**
 * Validates a path parameter as a UUID. Anything else becomes `400 VALIDATION_FAILED` with the
 * parameter name as the JSON Pointer path.
 *
 * @see docs/specs/API.md#1-conventions
 */
export function pathUuid(value: string | string[] | undefined, name: string): string {
  if (typeof value !== 'string' || !isUuid(value)) {
    throw new AppError('VALIDATION_FAILED', 'The request is invalid.', {
      details: [{ path: `/${name}`, code: 'invalid_uuid', message: 'Must be a UUID.' }],
    });
  }
  return value;
}
