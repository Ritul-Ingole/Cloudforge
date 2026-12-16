/** A fresh `Idempotency-Key` value for one logical request (API section 12). */
export function newIdempotencyKey(): string {
  return crypto.randomUUID();
}
