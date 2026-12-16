export { LIMITS, DOCKERFILE_MAX_LINES } from './sources/limits.js';
export { computeTreeDigest, compareUtf8 } from './sources/tree-digest.js';
export { safeJoin, isAllowlistedForAnalysis } from './sources/paths.js';
export { walk, nodeFs } from './sources/walk.js';
export type { SourceFs, EntryStat, WalkEntry, WalkResult } from './sources/walk.js';
export { createFixtureSource } from './sources/fixture-source.js';
export { SourceError } from './sources/types.js';
export type {
  AnalysisInput,
  Finding,
  RepoRef,
  RepoSource,
  SnapshotInfo,
  SourceErrorCode,
} from './sources/types.js';
