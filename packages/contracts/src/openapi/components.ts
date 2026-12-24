import './extend.js';
import { zodToOpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';
import * as contracts from '../index.js';

/**
 * Registers the contracts as named OpenAPI components (ADR-0006). This is the only place that imports
 * `@asteasolutions/zod-to-openapi` in this package, and the package index does not re-export it, so the library stays
 * out of the browser bundle. It is reached through the `@cloudforge/contracts/openapi` subpath only.
 *
 * A schema becomes a component when it is a DTO, a request or response body, the error envelope, the event envelope,
 * or one of the shared building blocks listed in `SHARED`. Query schemas are not components: they become parameters.
 * Names are the export names without `Schema`, so `EnvironmentDtoSchema` is `EnvironmentDto`.
 *
 * @see docs/architecture/adr/ADR-0006-schema-source-of-truth.md
 */

const BODY_SUFFIX = /(Dto|Response|Request|Envelope)Schema$/;

/** Building blocks that other components refer to. */
const SHARED = [
  'AnalysisResultSchema',
  'ComponentOverridesDocSchema',
  'CostEstimateSchema',
  'EndpointSchema',
  'IssueSchema',
  'OrgPolicySettingsSchema',
  'PolicyResultSchema',
  'PrincipalRefSchema',
  'TargetConfigSchema',
] as const;

/** Answers of the two GitHub webhook outcomes and other bodies that do not follow the suffix rule. */
const EXTRA = [
  'ArchitectProposalSchema',
  'DiagnosisReportSchema',
  'GithubWebhookAcceptedSchema',
  'GithubWebhookSeenSchema',
] as const;

const byCodePoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function componentName(key: string): string {
  return key.replace(/Schema$/, '');
}

/** `environment.created` becomes `EnvironmentCreatedEventData`. */
function eventDataName(type: string): string {
  const words = type.split(/[._]/).map((w) => `${w.slice(0, 1).toUpperCase()}${w.slice(1)}`);
  return `${words.join('')}EventData`;
}

/** The schemas that become components, sorted by name so the output does not depend on export order. */
export function componentSchemas(): [name: string, schema: z.ZodType][] {
  const all = contracts as unknown as Record<string, unknown>;
  const keys = new Set<string>([...SHARED, ...EXTRA]);
  for (const key of Object.keys(all)) {
    if (BODY_SUFFIX.test(key) && !key.endsWith('QuerySchema')) keys.add(key);
  }
  const found: [string, z.ZodType][] = [];
  for (const key of keys) {
    const value = all[key];
    if (!(value instanceof z.ZodType)) throw new Error(`Contract ${key} is not a Zod schema.`);
    found.push([componentName(key), value]);
  }
  for (const [type, schema] of Object.entries(contracts.EVENT_DATA_SCHEMAS)) {
    found.push([eventDataName(type), schema]);
  }
  return found.sort((a, b) => byCodePoint(a[0], b[0]));
}

/**
 * Names the schema instance itself, not a copy. `registry.register` alone names a copy, and the routes and the parent
 * DTOs hold the original instance, so without this every use would be written out in full instead of as a `$ref`.
 */
function nameInstance(name: string, schema: z.ZodType): void {
  // The library marks its metadata registry "use with caution". It is the only way to name the instance that the routes
  // and parent DTOs hold, and the contract tests check the output.
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- see above
  const registry = zodToOpenAPIRegistry;
  const previous = (registry.get(schema) ?? {}) as { _internal?: Record<string, unknown> };
  registry.add(schema, { ...previous, _internal: { ...previous._internal, refId: name } });
}

const JSON_TYPES = ['string', 'number', 'boolean', 'null', 'array', 'object'] as const;

/** Replaces the generated union of a recursive JSON schema by "any JSON value", keeping its component name. */
function describeAnyJson(schema: z.ZodType): void {
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- same registry access as nameInstance
  const registry = zodToOpenAPIRegistry;
  const previous = (registry.get(schema) ?? {}) as Record<string, unknown>;
  registry.add(schema, {
    ...previous,
    type: [...JSON_TYPES],
    additionalProperties: true,
    description: 'Any JSON value.',
  });
}

export function registerComponents(registry: OpenAPIRegistry): void {
  const schemas = componentSchemas();
  // `EventEnvelopeSchema.data` is `z.json()`, a recursive schema. Naming it lets the converter write one `$ref`
  // instead of expanding it forever. The document says only "any JSON value" (every JSON type, no self-reference),
  // because a component that refers to itself cannot be turned into TypeScript types (TS2502). The name and the
  // type list are document metadata only; parsing does not change.
  const json = contracts.EventEnvelopeSchema.shape.data;
  nameInstance('JsonValue', json);
  describeAnyJson(json);
  for (const [name, schema] of schemas) nameInstance(name, schema);
  registry.register('JsonValue', json);
  for (const [name, schema] of schemas) registry.register(name, schema);
}
