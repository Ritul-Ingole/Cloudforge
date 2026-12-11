import { z } from 'zod';

/** Query parameters of every list endpoint: `limit` 1-100 (default 20) and an opaque `cursor`. */
export const PageQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().min(1).optional(),
});
export type PageQuery = z.infer<typeof PageQuerySchema>;

/** Response shape of every list endpoint. */
export function pageSchema<T extends z.ZodType>(item: T) {
  return z.strictObject({ items: z.array(item), nextCursor: z.string().nullable() });
}

const CursorSchema = z.strictObject({ k: z.union([z.string(), z.number()]), id: z.string().min(1) });

function toBase64Url(text: string): string {
  let binary = '';
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

function fromBase64Url(value: string): string {
  const base64 = value.replaceAll('-', '+').replaceAll('_', '/');
  const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='));
  return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
}

/**
 * Encodes a sort key and row id as an opaque cursor (base64url of `{"k":…,"id":…}`).
 *
 * @see docs/specs/API.md#11-pagination-sorting-filtering
 */
export function encodeCursor(k: string | number, id: string): string {
  return toBase64Url(JSON.stringify({ k, id }));
}

/** Decodes a cursor; returns null for anything malformed or tampered with. */
export function decodeCursor(cursor: string): { k: string | number; id: string } | null {
  if (!/^[A-Za-z0-9_-]+$/.test(cursor)) return null;
  try {
    const parsed = CursorSchema.safeParse(JSON.parse(fromBase64Url(cursor)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
