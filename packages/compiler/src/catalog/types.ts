import type { TargetKind } from '@cloudforge/contracts';

/**
 * One module of the catalog: a curated building block the compiler may expand into resources.
 *
 * @see docs/specs/MODULE_CATALOG.md#1-metadata-format
 */
export type ModuleDef = {
  /** For example `ld-container-service`. */
  id: string;
  /** Semver of the module. */
  version: string;
  targetKind: TargetKind;
  scope: 'component' | 'environment';
  /** `null` for environment modules. */
  componentType: 'container-service' | 'postgres' | null;
  /** Repository-relative directory of the Terraform module; `null` for simulated modules. */
  source: string | null;
  /** Instance name in the IR: `"env"`, `"task"` or the component name. */
  instanceName: (component: string | null) => string;
  creates: {
    type: string;
    name: string;
    forEach: 'publicComponents' | null;
    supportsLabels: boolean;
    replaceAllowed: boolean;
  }[];
  inputs: { name: string; type: string; required: boolean; sensitive: boolean }[];
  outputs: string[];
  baselineReadySeconds: number;
};

export type ModuleCatalog = {
  /** Bump on ANY module or metadata change. */
  version: string;
  modules: ModuleDef[];
  /** Module id to SHA-256 of its Terraform files. Only modules whose directory exists have an entry. */
  contentDigests: Record<string, string>;
};
