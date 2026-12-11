import { z } from 'zod';
import { normalizeRelativePath } from './paths.js';

/** The only supported `apiVersion`. */
export const SPEC_API_VERSION = 'cloudforge.dev/v1';

/** Outputs a component type offers to `fromComponent` references. */
export const COMPONENT_OUTPUTS = {
  postgres: ['host', 'port', 'database', 'user', 'password', 'connectionUrl'],
  'container-service': ['internalUrl'],
} as const satisfies Record<string, readonly string[]>;

/** Tags a custom Zod issue with the stable `spec.*` code it must be reported as. */
const bad = (specCode: string, error: string) => ({ error, params: { specCode } });

const NAME = /^[a-z][a-z0-9-]{0,30}[a-z0-9]$/;
const COMPONENT_NAME = /^(?:[a-z][a-z0-9-]{0,18}[a-z0-9]|[a-z])$/;
const PG_IDENT = /^[a-z][a-z0-9_]{0,30}$/;
const ENV_KEY = /^[A-Z_][A-Z0-9_]{0,63}$/;
const SECRET_NAME = /^[a-z][a-z0-9-]{1,62}$/;
const AWS_REGION = /^[a-z]{2}(-[a-z]+)+-\d$/;
const DECIMAL = /^\d+(\.\d{1,6})?$/;
const IMAGE =
  /^(?:[a-z0-9._-]+(?::\d+)?\/)*[a-z0-9._-]+(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}|@sha256:[0-9a-f]{64})$/;
const RESERVED_ENV_PREFIXES = ['CF_', 'AWS_', 'ECS_'];

const pathError = bad('spec.path_invalid', 'Must be a relative POSIX path without ".." segments.');
const relativePath = z.string().refine((p) => normalizeRelativePath(p).ok, pathError);
const filePath = z.string().refine((p) => {
  const n = normalizeRelativePath(p);
  return n.ok && n.path !== '.';
}, pathError);
const sqlFile = z.string().refine(
  (p) => {
    const n = normalizeRelativePath(p);
    return n.ok && n.path !== '.' && n.path.endsWith('.sql');
  },
  bad('spec.path_invalid', 'Must be a relative path to a .sql file.'),
);

const positiveDecimal = z
  .string()
  .refine((v) => DECIMAL.test(v) && /[1-9]/.test(v), 'Must be a decimal string greater than 0.');

const name = z.string().regex(NAME);
const componentName = z.string().regex(COMPONENT_NAME);
const size = z.enum(['auto', 'xs', 's', 'm']);

const HealthCheckSchema = z.strictObject({
  path: z.string().max(200).startsWith('/'),
  expectStatus: z.number().int().min(200).max(399).optional(),
  intervalSeconds: z.number().int().min(2).max(60).optional(),
  timeoutSeconds: z.number().int().min(1).max(30).optional(),
  startPeriodSeconds: z.number().int().min(0).max(300).optional(),
  healthyThreshold: z.number().int().min(1).max(5).optional(),
});

const EnvValueSchema = z.union([
  z.strictObject({ value: z.string().max(4096) }),
  z.strictObject({ secretRef: z.string().regex(SECRET_NAME) }),
  z.strictObject({
    fromComponent: z.strictObject({ name: z.string().min(1).max(20), output: z.string().min(1).max(40) }),
  }),
]);

const EnvSchema = z.record(z.string().regex(ENV_KEY), EnvValueSchema).superRefine((env, ctx) => {
  const keys = Object.keys(env);
  if (keys.length > 50) {
    ctx.addIssue({
      code: 'custom',
      message: 'At most 50 entries are allowed.',
      params: { specCode: 'spec.invalid_value' },
    });
  }
  for (const key of keys) {
    if (RESERVED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      ctx.addIssue({
        code: 'custom',
        path: [key],
        message: `Names starting with ${RESERVED_ENV_PREFIXES.join(', ')} are reserved.`,
        params: { specCode: 'spec.reserved_env_name' },
      });
    }
  }
});

const ContainerServiceSchema = z
  .strictObject({
    name: componentName,
    type: z.literal('container-service'),
    build: z.strictObject({ context: relativePath, dockerfile: filePath.optional() }).optional(),
    image: z.string().max(200).regex(IMAGE).optional(),
    port: z.number().int().min(1024).max(65535),
    expose: z.enum(['public', 'internal']).optional(),
    size: size.optional(),
    healthCheck: HealthCheckSchema.optional(),
    env: EnvSchema.optional(),
    dependsOn: z.array(z.string().min(1).max(20)).optional(),
  })
  .refine(
    (c) => (c.build === undefined) !== (c.image === undefined),
    bad('spec.invalid_value', 'Exactly one of build or image is required.'),
  );

const PostgresSchema = z.strictObject({
  name: componentName,
  type: z.literal('postgres'),
  postgres: z.strictObject({
    version: z.literal('17'),
    database: z.string().regex(PG_IDENT).optional(),
    user: z.string().regex(PG_IDENT).optional(),
    seed: z.strictObject({ sqlFile }).optional(),
  }),
  expose: z.literal('internal').optional(),
  size: size.optional(),
});

/** One component of an environment spec or application manifest. */
export const ComponentSpecSchema = z.discriminatedUnion('type', [ContainerServiceSchema, PostgresSchema]);
export type ComponentSpec = z.infer<typeof ComponentSpecSchema>;

const ComponentsSchema = z
  .array(ComponentSpecSchema)
  .min(1)
  .max(6)
  .superRefine((components, ctx) => {
    const seen = new Set<string>();
    components.forEach((c, i) => {
      if (seen.has(c.name)) {
        ctx.addIssue({
          code: 'custom',
          path: [i, 'name'],
          message: 'Component names must be unique.',
          params: { specCode: 'spec.duplicate_component' },
        });
      }
      seen.add(c.name);
    });
  });

/**
 * `EnvironmentSpec` v1. Defaults are not applied here; `normalizeSpec` applies them.
 *
 * @see docs/specs/ENV_SPEC.md#2-environmentspec-v1--reference
 */
export const EnvironmentSpecV1Schema = z.strictObject({
  apiVersion: z.literal(SPEC_API_VERSION),
  kind: z.literal('EnvironmentSpec'),
  metadata: z.strictObject({ name, description: z.string().max(200).optional() }),
  spec: z.strictObject({
    target: name,
    region: z.string().regex(AWS_REGION).optional(),
    ttl: z.strictObject({ hours: z.number().int().min(1).max(168).optional() }).optional(),
    planningProfile: z.enum(['minimal-cost', 'balanced']).optional(),
    constraints: z
      .strictObject({
        maxHourlyCostUsd: positiveDecimal.optional(),
        maxTotalCostUsd: positiveDecimal.optional(),
      })
      .optional(),
    components: ComponentsSchema,
  }),
});
export type EnvironmentSpecV1 = z.infer<typeof EnvironmentSpecV1Schema>;

/**
 * `ApplicationManifest` v1 (`cloudforge.yaml` in a repository): components only.
 *
 * @see docs/specs/ENV_SPEC.md#3-applicationmanifest-v1-cloudforgeyaml-in-a-repository
 */
export const ApplicationManifestV1Schema = z.strictObject({
  apiVersion: z.literal(SPEC_API_VERSION),
  kind: z.literal('ApplicationManifest'),
  metadata: z.strictObject({ name }),
  components: ComponentsSchema,
});
export type ApplicationManifestV1 = z.infer<typeof ApplicationManifestV1Schema>;
