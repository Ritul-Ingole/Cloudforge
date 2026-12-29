import type {
  Endpoint,
  ExecutionChangeSummary,
  FailureCode,
  TargetConfig,
  TargetKind,
} from '@cloudforge/contracts';
import type { Candidate, IRResource } from '@cloudforge/compiler';
import type { Clock, Logger, Telemetry } from '@cloudforge/core';
import type { AwsAdapterSettings } from './aws/adapter.js';

/**
 * Adapter interface and its input and output types, exactly as in TERRAFORM_EXECUTION section 2, with
 * these differences (recorded in the CF-049 limitations): `destroy` returns `void` (ADR-0017 says
 * `DestroyOutput`), the interface lives in this file (ADR-0017 says `adapter.ts`), and targets are passed as
 * `ProvisionerTarget`.
 *
 * @see docs/specs/TERRAFORM_EXECUTION.md#2-adapter-types
 */

/**
 * The part of a deployment target an adapter reads. The provisioner may not depend on `@cloudforge/db`, so
 * this replaces `TargetRow`. Callers parse `target.config` with `TargetConfigSchema` first (the worker does
 * this in CF-050).
 */
export type ProvisionerTarget = {
  id: string;
  name: string;
  kind: TargetKind;
  config: TargetConfig;
  enabled: boolean;
  liveEnabled: boolean;
};

export type AdapterContext = {
  organizationId: string;
  environmentId: string;
  operationId: string;
  attempt: number;
  signal: AbortSignal;
  isCancelRequested(): boolean;
  log(level: 'debug' | 'info' | 'warn' | 'error', message: string): Promise<void>;
  clock: Clock;
  dataDir: string;
};

export type ImageRef = {
  component: string;
  kind: 'container' | 'postgres';
  buildKey: string;
  ref: string;
  digest: string;
};

/**
 * One image the local_docker adapter builds (BUILD_MODEL sections 1 and 2). The worker computes the build key
 * and reads the snapshot, so the adapter only runs the build.
 */
export type BuildSpec = {
  component: string;
  kind: 'container' | 'postgres';
  /** sha256(targetId|repositoryId|commitSha|component|buildConfigDigest), computed by the worker. */
  buildKey: string;
  /** Absolute snapshot root for container builds; null for postgres (the adapter generates the context). */
  snapshotDir: string | null;
  /** Container: the build context relative to the snapshot. Postgres: null. */
  context: string | null;
  /** Container: the Dockerfile relative to the context. Postgres: `Dockerfile` in the generated context. */
  dockerfile: string;
  /** Postgres seed SQL text, or null. Container: null. */
  seedSql: string | null;
  /** Whether the repository is trusted for builds (`trustedForBuild`). */
  trusted: boolean;
  /** The plan's commit, for the `cloudforge.commit` label. */
  commitSha: string;
};

export type PrepareInput = {
  target: ProvisionerTarget;
  candidate: Candidate;
  planId: string;
  action: 'create' | 'update';
  source: { dir: string | null; commitSha: string; repositoryId: string; trustedForBuild: boolean };
  /** Reusable artifacts found by build key. */
  existingImages: ImageRef[];
  /** Secret values the plan reads, materialized by the worker. Empty for the simulated target. */
  secrets: SecretMaterial;
  /** Images to build for local_docker, in component order. Empty for the simulated target. */
  buildSpecs: BuildSpec[];
};

export type PrepareOutput = {
  images: (ImageRef & { reused: boolean })[];
  /** `sha256` over the generated files (canonical). */
  configDigest: string;
  /** The saved plan; `null` for the simulated target. */
  artifact: { uri: string; sha256: string; sizeBytes: number } | null;
  summary: ExecutionChangeSummary;
  executionPlanDigest: string;
};

export type SecretMaterial =
  { kind: 'values'; values: Record<string, string> } | { kind: 'ssm'; arns: Record<string, string> };

export type ApplyInput = {
  target: ProvisionerTarget;
  candidate: Candidate;
  images: ImageRef[];
  artifact: PrepareOutput['artifact'];
  expectedConfigDigest: string;
  secrets: SecretMaterial;
};
export type ApplyOutput = { outputs: Record<string, unknown> };

export type HealthInput = {
  target: ProvisionerTarget;
  candidate: Candidate;
  endpoints: Endpoint[];
  timeoutSeconds: number;
};
export type HealthOutput = {
  healthy: boolean;
  checks: {
    component: string;
    attempts: number;
    lastStatus: number | null;
    ok: boolean;
    error: string | null;
  }[];
};

export type DestroyPlanInput = {
  target: ProvisionerTarget;
  environmentId: string;
  lastAppliedCandidate: Candidate | null;
};
export type DestroyPlanOutput = {
  empty: boolean;
  artifact: PrepareOutput['artifact'];
  summary: ExecutionChangeSummary;
};
export type DestroyInput = {
  target: ProvisionerTarget;
  artifact: PrepareOutput['artifact'];
  lastAppliedCandidate: Candidate | null;
};

export type ObserveInput =
  | { target: ProvisionerTarget; mode: 'environment'; environmentId: string; expected: IRResource[] }
  | { target: ProvisionerTarget; mode: 'discovery' };
export type ObservedResource = {
  address: string | null;
  type: string;
  providerId: string;
  labels: Record<string, string>;
  attributes: Record<string, string | number | boolean | null>;
  present: boolean;
};
export type ObserveOutput = { resources: ObservedResource[]; endpoints: Endpoint[] };

export interface ProvisionerAdapter {
  readonly kind: TargetKind;
  checkAvailability(
    target: ProvisionerTarget,
  ): Promise<{ status: 'available' | 'unavailable'; reason: string | null }>;
  prepare(input: PrepareInput, ctx: AdapterContext): Promise<PrepareOutput>;
  apply(input: ApplyInput, ctx: AdapterContext): Promise<ApplyOutput>;
  verifyHealth(input: HealthInput, ctx: AdapterContext): Promise<HealthOutput>;
  planDestroy(input: DestroyPlanInput, ctx: AdapterContext): Promise<DestroyPlanOutput>;
  destroy(input: DestroyInput, ctx: AdapterContext): Promise<void>;
  observe(input: ObserveInput, ctx: AdapterContext): Promise<ObserveOutput>;
  imageExists(ref: ImageRef, target: ProvisionerTarget): Promise<boolean>;
  /**
   * Removes the containers, networks and local state of an environment that no database row owns (the orphan
   * scan decides the ownership first). Optional: only local_docker implements it. Returns the resource count.
   */
  removeLeftovers?(
    input: { organizationId: string; environmentId: string },
    ctx: AdapterContext,
  ): Promise<{ removed: number }>;
}

/** The adapter failed in a known way. The worker maps `code` to the operation failure. */
export class AdapterError extends Error {
  readonly code: FailureCode;

  constructor(code: FailureCode, message: string) {
    super(message);
    this.name = 'AdapterError';
    this.code = code;
  }
}

/**
 * The adapter's process died mid-apply (a simulated crash). Deliberately not an `AdapterError`: the
 * worker maps it to `outcome_unknown` instead of a failure code.
 */
export class AdapterProcessCrash extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AdapterProcessCrash';
  }
}

/** File operations of the simulator. Tests replace parts of it to inject failures. */
export type SimulatorFs = {
  mkdir(path: string, opts: { recursive: true; mode: number }): Promise<unknown>;
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  writeFile(path: string, data: string, opts: { mode: number; flag: 'wx' }): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  rm(path: string, opts: { force: true }): Promise<void>;
  readdir(path: string): Promise<string[]>;
};

/** Settings of the local_docker adapter. The worker reads them from its config (packages/config). */
export type LocalDockerSettings = {
  /** LOCAL_DOCKER_ENABLED. When false every local_docker call reports the target unavailable. */
  enabled: boolean;
  /** Absolute path of the Terraform binary (TERRAFORM_BIN). Must be Terraform 1.16.x. */
  terraformBin: string;
  /** DOCKER_HOST, or null for the Docker CLI default socket. */
  dockerHost: string | null;
  /** The caller's real HOME (the Docker CLI reads `$HOME/.docker`). */
  home: string;
  /** PATH for the Docker and Terraform children. */
  path: string;
  /** Absolute `CF_DATA_DIR`. Workdirs, saved plans, state and snapshots live below it. */
  dataDir: string;
  /** Absolute directory holding `ld-network`, `ld-container-service` and `ld-postgres` module sources. */
  modulesDir: string;
  /** Absolute path of the committed provider lock file (ADR-0009). */
  providerLockFile: string;
  /** Digest-pinned Postgres base image (infra/local/images.json). */
  postgresBaseImage: string;
  logger: Logger;
  /** Spans and metrics for Terraform commands and builds. Optional. */
  telemetry?: Telemetry;
};

export type ProvisionerDeps = {
  fs?: SimulatorFs;
  localDocker?: LocalDockerSettings;
  /** Settings of the aws adapter. Absent: the aws adapter refuses every call with `TARGET_UNAVAILABLE`. */
  aws?: AwsAdapterSettings;
};
