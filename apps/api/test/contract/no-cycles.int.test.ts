import '@cloudforge/contracts/openapi';
import { describe, expect, it } from 'vitest';
import { buildDocument, collectRouteDefs } from '../../scripts/openapi.js';

type Schemas = Record<string, unknown>;
const doc = buildDocument(collectRouteDefs());
const schemas = (doc.components?.schemas ?? {}) as Schemas;

const REF = /#\/components\/schemas\/([A-Za-z0-9_]+)/g;
const refsOf = (name: string): string[] => [
  ...new Set([...JSON.stringify(schemas[name]).matchAll(REF)].map((m) => m[1] ?? '')),
];

/** Component names that can reach themselves, alone or through other components. */
function cyclic(): string[] {
  const found: string[] = [];
  for (const start of Object.keys(schemas)) {
    const seen = new Set<string>();
    const stack = refsOf(start);
    while (stack.length > 0) {
      const next = stack.pop() ?? '';
      if (next === start) {
        found.push(start);
        break;
      }
      if (seen.has(next) || schemas[next] === undefined) continue;
      seen.add(next);
      stack.push(...refsOf(next));
    }
  }
  return found;
}

describe('the document has no self-referencing component (TS2502 in generated SDK types)', () => {
  it('no component schema refers to itself, directly or through others', () => {
    expect(cyclic()).toEqual([]);
  });

  it('JsonValue is "any JSON value" and EventEnvelope.data points at it', () => {
    const json = schemas['JsonValue'] as Record<string, unknown>;
    expect(json['description']).toBe('Any JSON value.');
    expect(json['type']).toEqual(['string', 'number', 'boolean', 'null', 'array', 'object']);
    expect(JSON.stringify(json)).not.toContain('$ref');
    const envelope = schemas['EventEnvelope'] as { properties: { data: unknown } };
    expect(envelope.properties.data).toEqual({ $ref: '#/components/schemas/JsonValue' });
  });
});
