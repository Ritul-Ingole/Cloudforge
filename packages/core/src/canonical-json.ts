import { AppError } from './errors.js';

function fail(reason: string): never {
  throw new AppError('INTERNAL', `canonicalJson: ${reason}`);
}

function isPlainObject(value: object): boolean {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function serialize(value: unknown, path: string): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return JSON.stringify(value);
    case 'number':
      if (!Number.isFinite(value)) fail(`non-finite number at ${path}`);
      return JSON.stringify(value);
    case 'undefined':
      return fail(`undefined at ${path}`);
    case 'bigint':
      return fail(`bigint at ${path}`);
    case 'function':
      return fail(`function at ${path}`);
    case 'symbol':
      return fail(`symbol at ${path}`);
    default:
      break;
  }
  const obj = value;
  if (Array.isArray(obj)) {
    const items = obj.map((item: unknown, index) => serialize(item, `${path}[${String(index)}]`));
    return `[${items.join(',')}]`;
  }
  if (!isPlainObject(obj)) fail(`unsupported object type at ${path}`);
  const record = obj as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of Object.keys(record).sort()) {
    const item = record[key];
    if (item === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${serialize(item, `${path}.${key}`)}`);
  }
  return `{${parts.join(',')}}`;
}

/**
 * Serializes a JSON-safe value deterministically: object keys sorted by string comparison, no
 * whitespace, `undefined` object values omitted. Throws `AppError('INTERNAL')` for values that
 * have no canonical form (NaN, Infinity, bigint, Date, Map, Set, functions, symbols, class instances).
 *
 * @see docs/specs/COMPILER.md#2-determinism-rules
 */
export function canonicalJson(value: unknown): string {
  return serialize(value, '$');
}
