import { v7, validate } from 'uuid';

/**
 * Creates a new time-ordered UUIDv7 identifier.
 *
 * @see docs/architecture/MODULES.md#53-time-and-ids
 */
export function newId(): string {
  return v7();
}

/** Returns true when the value is a well-formed UUID string. */
export function isUuid(v: string): boolean {
  return validate(v);
}
