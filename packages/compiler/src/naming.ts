import { sha256Hex } from '@cloudforge/core';

/**
 * Resource naming prefix: `"cf-" + name.slice(0, 24) without trailing hyphens + "-" + envShort`, where
 * `envShort` is the first 6 hex characters of the SHA-256 of the environment id. At most 34 characters.
 *
 * @see docs/specs/COMPILER.md#71-naming-and-ownership
 */
export function naming(env: { id: string; name: string }): { prefix: string; envShort: string } {
  const envShort = sha256Hex(env.id).slice(0, 6);
  return { prefix: `cf-${env.name.slice(0, 24).replace(/-+$/, '')}-${envShort}`, envShort };
}

/** Name of a component-scoped resource: `<prefix>-<component>` (at most 55 characters). */
export function resourceName(prefix: string, component: string): string {
  return `${prefix}-${component}`;
}

/**
 * Ownership labels (Docker labels or AWS tags) for an environment, or for one component of it when
 * `component` is given. Plan ids and commit SHAs are not labels (changing them would replace resources).
 *
 * @see docs/specs/COMPILER.md#71-naming-and-ownership
 */
export function ownershipLabels(
  ctx: { organizationId: string; environmentId: string; catalogVersion: string },
  component?: string,
): Record<string, string> {
  return {
    'cloudforge.catalog': ctx.catalogVersion,
    ...(component === undefined ? {} : { 'cloudforge.component': component }),
    'cloudforge.env': ctx.environmentId,
    'cloudforge.managed': 'true',
    'cloudforge.org': ctx.organizationId,
  };
}
