import type { OrgPolicySettings, TargetConfig, TargetKind } from '@cloudforge/contracts';
import type { NormalizedSpec } from '@cloudforge/spec';
import type { ModuleCatalog } from './catalog/types.js';

/**
 * Placeholder for the pricing catalog. Replaced by the PricingCatalog type from
 * @cloudforge/contracts in CF-037.
 */
export type PricingCatalog = { readonly version: string };

/**
 * Everything `compile()` needs. Parsing and normalization of the spec happen before compilation.
 *
 * @see docs/specs/COMPILER.md#1-inputs-and-outputs
 */
export type CompileInput = {
  organizationId: string;
  environment: { id: string; name: string };
  action: 'create' | 'update';
  spec: NormalizedSpec;
  specDigest: string;
  /** 40 hex characters. */
  commitSha: string;
  target: {
    id: string;
    name: string;
    kind: TargetKind;
    enabled: boolean;
    configVersion: number;
    config: TargetConfig;
  };
  orgPolicy: { version: number; settings: OrgPolicySettings };
  /** Organization secret names. */
  availableSecretNames: string[];
  /** `repositories.trusted_for_build` (fixtures: true). */
  repositoryTrustedForBuild: boolean;
  requestedProfile: 'minimal-cost' | 'balanced';
  catalog: ModuleCatalog;
  /** `null` makes the cost "unknown". */
  pricing: PricingCatalog | null;
};

/** One logical edge per `(from, to)`: all kinds and env variables that cause it, each sorted. */
export type GraphEdge = {
  from: string;
  to: string;
  kinds: ('dependsOn' | 'reference')[];
  /** Env variable names behind `reference` edges. A `dependsOn` edge has no via. */
  vias: string[];
};

/** Output of stage 3. `order` lists dependencies before the components that need them. */
export type ResolvedGraph = { nodes: string[]; edges: GraphEdge[]; order: string[] };
