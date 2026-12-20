import type { FailureCode } from '@cloudforge/contracts';
import type { AdapterContext, ImageRef } from '../types.js';
import { AdapterError } from '../types.js';

/**
 * Build executor types (BUILD_MODEL section 2). `BuildResult` has no `reused` field: the caller decides reuse
 * from the artifacts row and `exists(ref)`.
 *
 * @see docs/specs/BUILD_MODEL.md#2-interface
 */

type BuildRequestCommon = {
  /** sha256(targetId|repositoryId|commitSha|component|buildConfigDigest). */
  buildKey: string;
  component: string;
  /** Absolute. For `container` it lies inside the snapshot; for `postgres` it is the generated directory. */
  contextDir: string;
  /** Relative to contextDir. */
  dockerfile: string;
  /** Ownership labels and cloudforge.commit / cloudforge.build-key. Each becomes its own `--label` argument. */
  labels: Record<string, string>;
  timeoutSeconds: number;
};

/** A container build from a repository snapshot. Only these builds are gated on trust and containment. */
export type ContainerBuildRequest = BuildRequestCommon & {
  kind: 'container';
  /** Absolute snapshot root. Context and Dockerfile must resolve inside it. */
  snapshotDir: string;
  /** Set by the caller from the repository connection (`trustedForBuild`). False refuses the build. */
  repositoryTrusted: boolean;
};

/** A Postgres image built from a context the caller generated (generatePostgresContext). */
export type PostgresBuildRequest = BuildRequestCommon & { kind: 'postgres' };

export type BuildRequest = ContainerBuildRequest | PostgresBuildRequest;

/** `ref` and `digest` are both `sha256:<image id>` for local builds. */
export type BuildResult = { ref: string; digest: string; durationMs: number; logBytes: number };

export interface BuildExecutor {
  build(req: BuildRequest, ctx: AdapterContext): Promise<BuildResult>;
  /** True when `docker image inspect` finds the image. Throws BUILD_INFRA_ERROR when the daemon is down. */
  exists(ref: ImageRef): Promise<boolean>;
}

/** Last 200 sanitized log lines travel with a BUILD_FAILED error. */
export const LOG_TAIL_LINES = 200;

export class BuildError extends AdapterError {
  readonly logTail: string[];

  constructor(code: FailureCode, message: string, logTail: string[] = []) {
    super(code, message);
    this.name = 'BuildError';
    this.logTail = logTail;
  }
}
