import fc from 'fast-check';
import type { AnalysisResult, ComponentOverridesDoc } from '@cloudforge/contracts';
import { ComponentOverridesDocSchema } from '@cloudforge/contracts';

/** Fixed seed and bounded run count for every property test. A failure message includes the seed. */
export const PROPERTY_SEED = 20_270_105;
export const NUM_RUNS = 200;

export function assertProperty<T>(property: fc.IProperty<T>): void {
  try {
    fc.assert(property, { seed: PROPERTY_SEED, numRuns: NUM_RUNS });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Property failed (seed ${String(PROPERTY_SEED)}, numRuns ${String(NUM_RUNS)}):\n${message}`,
      { cause: error },
    );
  }
}

/** Component names of the fixtures plus one that never exists. */
const NAMES = ['a', 'api', 'app', 'b', 'db', 'ghost', 'web'] as const;
const name = fc.constantFrom(...NAMES);
const envName = fc.constantFrom('API_KEY', 'API_URL', 'DATABASE_URL', 'LOG_LEVEL', 'X');

const envOverride = fc.oneof(
  fc.record({
    value: fc.oneof(fc.string({ maxLength: 40 }), fc.constantFrom('example-not-a-real-key', 'info')),
  }),
  fc.record({ secretRef: fc.constantFrom('db-pass', 'token-1') }),
  fc.record({
    fromComponent: fc.record({ name, output: fc.constantFrom('internalUrl', 'connectionUrl') }),
  }),
  fc.constant({ remove: true as const }),
);

const componentOverride = fc.record(
  {
    exclude: fc.boolean(),
    type: fc.constantFrom('container-service', 'postgres'),
    port: fc.integer({ min: 1, max: 65535 }),
    expose: fc.constantFrom('public', 'internal'),
    healthPath: fc.string({ maxLength: 20 }).map((s) => `/${s}`),
    build: fc.record({
      context: fc.string({ minLength: 1, maxLength: 20 }),
      dockerfile: fc.string({ minLength: 1, maxLength: 20 }),
    }),
    env: fc.dictionary(envName, envOverride, { maxKeys: 4 }),
  },
  { requiredKeys: [] },
);

const edge = fc.record({ from: name, to: name });

/** Random override documents that satisfy `ComponentOverridesDocSchema`. */
export const overridesDoc: fc.Arbitrary<ComponentOverridesDoc> = fc
  .record({
    components: fc.dictionary(name, componentOverride, { maxKeys: 5 }),
    edges: fc.record({
      add: fc.array(edge, { maxLength: 5 }),
      remove: fc.array(edge, { maxLength: 5 }),
    }),
  })
  .map((doc) => ComponentOverridesDocSchema.parse(doc));

/** Recursively freezes `value` so any later mutation throws in strict mode. */
export function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

const bytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
const SEVERITY = { error: 0, warning: 1, info: 2 } as const;

/** Independent checks of the sort order and evidence rules of REPO_INTELLIGENCE section 6. */
export function structureProblems(r: AnalysisResult): string[] {
  const problems: string[] = [];
  const ascending = <T>(label: string, items: T[], key: (item: T) => (string | number)[]) => {
    for (let i = 1; i < items.length; i++) {
      const a = key(items[i - 1] as T);
      const b = key(items[i] as T);
      for (let k = 0; k < a.length; k++) {
        const x = a[k] as string | number;
        const y = b[k] as string | number;
        const c = typeof x === 'number' && typeof y === 'number' ? x - y : bytes(String(x), String(y));
        if (c < 0) break;
        if (c > 0) {
          problems.push(`${label} not sorted at ${String(i)}`);
          break;
        }
      }
    }
  };
  ascending('components', r.components, (c) => [c.name]);
  ascending('edges', r.edges, (e) => [e.from, e.to, e.kind]);
  ascending('findings', r.findings, (f) => [SEVERITY[f.severity], f.code, f.file ?? '', f.pointer ?? '']);
  ascending('evidence', r.evidence, (e) => [e.file, e.pointer ?? '', e.line ?? 0, e.note]);

  if (r.evidence.some((e, i) => e.id !== `E${String(i + 1)}`)) problems.push('evidence ids have gaps');
  const ids = new Set(r.evidence.map((e) => e.id));
  const used = new Set<string>();
  for (const item of [...r.components, ...r.edges]) {
    for (const id of item.evidence) {
      used.add(id);
      if (!ids.has(id)) problems.push(`unknown evidence ${id}`);
    }
  }
  if (used.size !== ids.size) problems.push('unused evidence');
  const names = new Set(r.components.map((c) => c.name));
  if (names.size !== r.components.length) problems.push('duplicate component names');
  for (const e of r.edges)
    if (!names.has(e.from) || !names.has(e.to)) problems.push('edge to missing component');
  if (r.findings.filter((f) => f.code === 'analysis.dependency_cycle').length > 1)
    problems.push('duplicate cycle finding');
  return problems;
}
