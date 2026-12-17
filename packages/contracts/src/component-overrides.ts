import { z } from 'zod';

/**
 * User corrections to a repository analysis. Stored separately from the analysis row and applied
 * on read by `applyOverrides` in `@cloudforge/repo-intel`.
 *
 * @see docs/specs/REPO_INTELLIGENCE.md#8-overrides
 */

/** Maximum number of components with an override in one document. */
export const MAX_OVERRIDE_COMPONENTS = 20;
/** Maximum number of env overrides for one component. */
export const MAX_OVERRIDE_ENV_ENTRIES = 50;
/** Maximum number of edge changes (additions plus removals) in one document. */
export const MAX_OVERRIDE_EDGE_CHANGES = 50;

const EnvOverrideSchema = z.union([
  z.strictObject({ value: z.string().max(4096) }),
  z.strictObject({ secretRef: z.string().min(1).max(63) }),
  z.strictObject({
    fromComponent: z.strictObject({ name: z.string().min(1).max(64), output: z.string().min(1).max(40) }),
  }),
  z.strictObject({ remove: z.literal(true) }),
]);

const ComponentOverrideSchema = z.strictObject({
  exclude: z.boolean().exactOptional(),
  type: z.enum(['container-service', 'postgres']).exactOptional(),
  port: z.number().int().min(1).max(65535).exactOptional(),
  expose: z.enum(['public', 'internal']).exactOptional(),
  healthPath: z.string().max(200).startsWith('/').exactOptional(),
  build: z
    .strictObject({ context: z.string().min(1).max(255), dockerfile: z.string().min(1).max(255) })
    .exactOptional(),
  env: z
    .record(z.string().min(1).max(64), EnvOverrideSchema)
    .refine((env) => Object.keys(env).length <= MAX_OVERRIDE_ENV_ENTRIES, {
      error: `At most ${String(MAX_OVERRIDE_ENV_ENTRIES)} env entries per component.`,
    })
    .exactOptional(),
});

const EdgeRefSchema = z.strictObject({ from: z.string().min(1).max(64), to: z.string().min(1).max(64) });

export const ComponentOverridesDocSchema = z
  .strictObject({
    components: z
      .record(z.string().min(1).max(64), ComponentOverrideSchema)
      .refine((components) => Object.keys(components).length <= MAX_OVERRIDE_COMPONENTS, {
        error: `At most ${String(MAX_OVERRIDE_COMPONENTS)} components.`,
      }),
    edges: z.strictObject({
      add: z.array(EdgeRefSchema).max(MAX_OVERRIDE_EDGE_CHANGES),
      remove: z.array(EdgeRefSchema).max(MAX_OVERRIDE_EDGE_CHANGES),
    }),
  })
  .refine((doc) => doc.edges.add.length + doc.edges.remove.length <= MAX_OVERRIDE_EDGE_CHANGES, {
    error: `At most ${String(MAX_OVERRIDE_EDGE_CHANGES)} edge changes.`,
    path: ['edges'],
  });
export type ComponentOverridesDoc = z.infer<typeof ComponentOverridesDocSchema>;
