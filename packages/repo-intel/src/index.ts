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
export { createGithubClient, isAllowedRedirect } from './github/client.js';
export type {
  GitHubClient,
  GithubClientConfig,
  GithubLogger,
  GithubRepoInfo,
  RefInfo,
} from './github/client.js';
export { GithubError, errorForStatus, toGithubError } from './github/errors.js';
export type { GithubErrorCode } from './github/errors.js';
export { createInstallationTokens, REFRESH_BEFORE_MS } from './github/auth.js';
export { encodeCursor, decodeCursor, nextPageFromLink } from './github/pagination.js';
export { extractTarballSafely } from './sources/extract.js';
export type { ExtractLimits } from './sources/extract.js';
export { createGithubSource } from './sources/github-source.js';
export { ANALYZER_VERSION, analyzeSnapshot } from './analysis/analyze.js';
export { resultDigest } from './analysis/digest.js';
export type { AnalysisResult, DetectedComponent, DetectedEdge, Evidence } from './analysis/types.js';
export { applyOverrides } from './analysis/overrides.js';
export { draftSpecFromAnalysis } from './analysis/draft.js';
