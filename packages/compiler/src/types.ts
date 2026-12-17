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

/**
 * Placeholders in module inputs. The compiler does not know image IDs, digests, secret values or
 * module outputs; it writes these markers instead, and later stages replace them. Every marker is an
 * object with a single `$`-prefixed key, so it can never collide with a plain input value.
 *
 * - `{ "$buildRef": "<component>" }`: the image built from the repository for that component
 *   (local: image ID `sha256:...`; aws: `<ecr>@sha256:...`). Resolved at prepare time.
 * - `{ "$postgresImage": "<component>" }`: the Postgres image for that component (plain or with the
 *   seed SQL baked in). Resolved at prepare time.
 * - `{ "$imageRef": "<image>" }`: an allowlisted external image (`image:` in the spec), pulled and
 *   resolved to a digest at prepare time.
 * - `{ "$secretKey": "<key>" }`: a secret by key (`org:<name>` or `env:<generated name>`). The value
 *   is materialized by the worker at apply time and never appears in the IR.
 * - `{ "$moduleOutput": "<instance>.<output>" }`: an output of another module instance, for example
 *   `env.network_name`. The Terraform generator turns it into `${module.<instance>.<output>}`.
 *
 * Environment variables that hold secrets are not markers but entries `{ name, secretKey }` in the
 * `secret_environment` (local Docker) or `secrets` (aws container) inputs.
 *
 * @see docs/specs/TERRAFORM_EXECUTION.md#5-generated-configuration
 */
export type BuildRef = { $buildRef: string };
export type PostgresImageRef = { $postgresImage: string };
export type ImageRef = { $imageRef: string };
export type SecretKeyRef = { $secretKey: string };
export type ModuleOutputRef = { $moduleOutput: string };
/** A secret environment variable: the variable name and the key of the secret that fills it. */
export type SecretEnvEntry = { name: string; secretKey: string };

export const buildRef = (component: string): BuildRef => ({ $buildRef: component });
export const postgresImage = (component: string): PostgresImageRef => ({ $postgresImage: component });
export const imageRef = (image: string): ImageRef => ({ $imageRef: image });
export const secretKeyRef = (key: string): SecretKeyRef => ({ $secretKey: key });
export const moduleOutput = (instance: string, output: string): ModuleOutputRef => ({
  $moduleOutput: `${instance}.${output}`,
});

/** One planned resource. `forEachKeys` is an addition beyond COMPILER section 7.3 (see below). */
export type IRResource = {
  /** For example `module.api.docker_container.this`. */
  address: string;
  type: string;
  /** `"env"`, `"task"` or a component name. */
  moduleInstance: string;
  moduleId: string;
  moduleVersion: string;
  component: string | null;
  /** `create` for action create; `update_or_noop` for action update. */
  expectedAction: 'create' | 'update_or_noop';
  /** From the catalog metadata. */
  replaceAllowed: boolean;
  /**
   * Expected `for_each` keys of resources that the catalog marks `forEach: 'publicComponents'`
   * (AWS ingress rules, `"<component>|<cidr>"`), sorted. Terraform plan addresses carry these keys
   * (`...ingress_rule.public["web|203.0.113.4/32"]`) and are matched to this address without the index.
   *
   * @see docs/specs/POLICY_AND_COST.md#61-action-compatibility
   */
  forEachKeys?: string[];
};

/**
 * Environment intermediate representation: what to create, independent of how a target builds it.
 *
 * @see docs/specs/COMPILER.md#73-expansion
 */
export type EnvironmentIR = {
  target: { kind: TargetKind; name: string; region: string | null };
  naming: { prefix: string; envShort: string };
  /**
   * Environment-level ownership labels (`cloudforge.managed`, `.org`, `.env`, `.catalog`). The simulated
   * target has no label inputs: the simulator derives the labels of a resource from these labels plus the
   * `component` of its module instance.
   */
  labels: Record<string, string>;
  /** Sorted by `instance`. */
  moduleInstances: {
    instance: string;
    moduleId: string;
    moduleVersion: string;
    component: string | null;
    inputs: Record<string, unknown>;
    /**
     * Addition beyond COMPILER section 7.3: for component instances, the sorted names of the components
     * this component depends on (targets of its graph edges). Omitted for environment instances. It
     * becomes `depends_on` in the generated main.tf.json (TERRAFORM_EXECUTION section 5).
     */
    dependsOn?: string[];
  }[];
  /** Sorted by `address`. */
  resources: IRResource[];
  /** Secrets the worker must create or load before apply; sorted by `secretKey`. */
  secretsToMaterialize: { secretKey: string; kind: 'org' | 'generated'; name: string }[];
};

/** Sizing decisions of one planning profile, before expansion. */
export type CandidateShell = {
  profile: 'minimal-cost' | 'balanced';
  resolvedSizes: Record<string, 'xs' | 's' | 'm'>;
  aws: { capacityProvider: 'FARGATE' | 'FARGATE_SPOT'; taskCpu: number; taskMemory: number } | null;
};
