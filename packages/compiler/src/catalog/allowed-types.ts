import type { TargetKind } from '@cloudforge/contracts';
import { MODULE_CATALOG } from './catalog.js';

/**
 * Resource types a target kind may create: the union of `creates[].type` of its modules, in
 * catalog order. This is the allow-list of execution policy X-RESOURCE-TYPES.
 *
 * @see docs/specs/MODULE_CATALOG.md#3-allowed-resource-types-execution-policy-x-resource-types
 */
export function allowedResourceTypes(kind: TargetKind): string[] {
  const types: string[] = [];
  for (const module of MODULE_CATALOG.modules) {
    if (module.targetKind !== kind) continue;
    for (const created of module.creates) if (!types.includes(created.type)) types.push(created.type);
  }
  return types;
}
