/**
 * Finding as shaped in REPO_INTELLIGENCE section 3 and 6.
 * Declared locally for now; section 6 places it in `@cloudforge/contracts` (`analysis.ts`).
 * A later task should turn this into a re-export.
 */
export type Finding = {
  code: string;
  severity: 'info' | 'warning' | 'error';
  message: string;
  file?: string;
  pointer?: string;
};

export type RepoRef = { type: 'branch' | 'pull_request' | 'commit'; name: string };

export type SnapshotInfo = {
  commitSha: string;
  fileCount: number;
  totalBytes: number;
  treeDigest: string;
  findings: Finding[];
};

export type AnalysisInput = {
  commitSha: string;
  treeDigest: string;
  files: { path: string; content: string }[];
  existence: string[];
  findings: Finding[];
};

export interface RepoSource {
  resolve(ref: RepoRef): Promise<{ commitSha: string }>;
  /** Copies the full tree for builds. */
  materialize(commitSha: string, destDir: string): Promise<SnapshotInfo>;
  /** Returns allowlisted files only. */
  readForAnalysis(commitSha: string, rootPath: string): Promise<AnalysisInput>;
}

export type SourceErrorCode = 'REPO_TOO_LARGE' | 'SOURCE_NOT_FOUND' | 'SOURCE_FETCH_FAILED';

export class SourceError extends Error {
  readonly code: SourceErrorCode;

  constructor(code: SourceErrorCode, message: string) {
    super(message);
    this.name = 'SourceError';
    this.code = code;
  }
}
