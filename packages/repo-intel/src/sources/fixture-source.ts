import path from 'node:path';
import { sha256Hex } from '@cloudforge/core';
import { normalizeRelativePath } from '@cloudforge/spec';
import { DOCKERFILE_MAX_LINES, LIMITS } from './limits.js';
import { isAllowlistedForAnalysis, safeJoin } from './paths.js';
import { computeTreeDigest } from './tree-digest.js';
import {
  SourceError,
  type AnalysisInput,
  type Finding,
  type RepoRef,
  type RepoSource,
  type SnapshotInfo,
} from './types.js';
import { nodeFs, walk, type SourceFs, type WalkEntry } from './walk.js';

const FIXTURE_NAME = /^[a-z0-9-]+$/;

type HashedEntry = WalkEntry & { sha256: string };
type Scan = {
  commitSha: string;
  treeDigest: string;
  files: HashedEntry[];
  totalBytes: number;
  findings: Finding[];
};

function isNotFound(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ENOENT';
}

/**
 * Local fixture source. Fixtures are plain directories under `fixturesDir`, always trusted for
 * build, with the single ref branch `main`. Nothing from a fixture is executed or imported.
 * `fs` is only for tests (to record calls); production code uses the default.
 */
export function createFixtureSource(
  fixturesDir: string,
  fixtureName: string,
  fs: SourceFs = nodeFs,
): RepoSource {
  async function fixtureRoot(): Promise<string> {
    const dir = FIXTURE_NAME.test(fixtureName) ? safeJoin(fixturesDir, fixtureName) : null;
    if (dir === null) throw new SourceError('SOURCE_NOT_FOUND', 'Unknown fixture');
    try {
      const st = await fs.lstat(dir);
      if (!st.isDirectory()) throw new SourceError('SOURCE_NOT_FOUND', 'Unknown fixture');
    } catch (err) {
      if (err instanceof SourceError) throw err;
      if (isNotFound(err)) throw new SourceError('SOURCE_NOT_FOUND', 'Unknown fixture');
      throw err;
    }
    return dir;
  }

  async function scan(): Promise<Scan> {
    const root = await fixtureRoot();
    const walked = await walk(root, fs);
    const files: HashedEntry[] = [];
    for (const entry of walked.files) {
      files.push({ ...entry, sha256: sha256Hex(await fs.readFile(entry.abs)) });
    }
    const treeDigest = computeTreeDigest(files.map((f) => ({ path: f.path, sha256: f.sha256 })));
    return {
      commitSha: sha256Hex(treeDigest).slice(0, 40),
      treeDigest,
      files,
      totalBytes: walked.totalBytes,
      findings: walked.findings,
    };
  }

  async function scanAt(commitSha: string): Promise<Scan> {
    const scanned = await scan();
    if (scanned.commitSha !== commitSha) throw new SourceError('SOURCE_NOT_FOUND', 'Unknown commit');
    return scanned;
  }

  return {
    async resolve(ref: RepoRef) {
      const scanned = await scan();
      const ok =
        (ref.type === 'branch' && ref.name === 'main') ||
        (ref.type === 'commit' && ref.name === scanned.commitSha);
      if (!ok) throw new SourceError('SOURCE_NOT_FOUND', 'Unknown ref');
      return { commitSha: scanned.commitSha };
    },

    async materialize(commitSha: string, destDir: string): Promise<SnapshotInfo> {
      const scanned = await scanAt(commitSha);
      // Safe default (not in the spec): never write into a directory that already has content.
      try {
        if ((await fs.readdir(destDir)).length > 0) {
          throw new SourceError('SOURCE_FETCH_FAILED', 'Destination directory is not empty');
        }
      } catch (err) {
        if (err instanceof SourceError) throw err;
        if (!isNotFound(err)) throw err;
      }
      await fs.mkdir(destDir);
      for (const entry of scanned.files) {
        const target = safeJoin(destDir, entry.path);
        if (target === null) throw new SourceError('SOURCE_FETCH_FAILED', 'Unsafe path in snapshot');
        const data = await fs.readFile(entry.abs);
        if (sha256Hex(data) !== entry.sha256) {
          throw new SourceError('SOURCE_FETCH_FAILED', `File changed while copying: ${entry.path}`);
        }
        await fs.mkdir(path.dirname(target));
        await fs.writeFile(target, data);
      }
      return {
        commitSha,
        fileCount: scanned.files.length,
        totalBytes: scanned.totalBytes,
        treeDigest: scanned.treeDigest,
        findings: scanned.findings,
      };
    },

    async readForAnalysis(commitSha: string, rootPath: string): Promise<AnalysisInput> {
      // Validated first: a bad rootPath must not cause any filesystem access.
      const normalized = normalizeRelativePath(rootPath);
      if (!normalized.ok) throw new SourceError('SOURCE_NOT_FOUND', 'Invalid root path');
      const prefix = normalized.path === '.' ? '' : `${normalized.path}/`;

      const scanned = await scanAt(commitSha);
      const inRoot = scanned.files
        .filter((f) => f.path.startsWith(prefix))
        .map((f) => ({ entry: f, rel: f.path.slice(prefix.length) }));
      if (prefix !== '' && inRoot.length === 0) {
        throw new SourceError('SOURCE_NOT_FOUND', 'Root path not found');
      }

      const findings: Finding[] = scanned.findings.filter((f) => f.file?.startsWith(prefix) ?? false);
      const files: { path: string; content: string }[] = [];
      let returnedBytes = 0;
      for (const { entry, rel } of inRoot) {
        if (!isAllowlistedForAnalysis(rel)) continue;
        const data = await fs.readFile(entry.abs);
        if (sha256Hex(data) !== entry.sha256) {
          throw new SourceError('SOURCE_FETCH_FAILED', `File changed while reading: ${rel}`);
        }
        let text: Buffer = Buffer.from(data);
        if (text.length > LIMITS.analysisFileBytes) {
          text = text.subarray(0, LIMITS.analysisFileBytes);
          findings.push({
            code: 'source.file_truncated',
            severity: 'warning',
            message: `File truncated to ${String(LIMITS.analysisFileBytes)} bytes: ${rel}`,
            file: rel,
          });
        }
        let content = text.toString('utf8');
        if (rel.endsWith('Dockerfile')) {
          content = content.split('\n').slice(0, DOCKERFILE_MAX_LINES).join('\n');
        }
        returnedBytes += Buffer.byteLength(content, 'utf8');
        if (returnedBytes > LIMITS.analysisTotalBytes) {
          throw new SourceError('REPO_TOO_LARGE', 'Analysis input is too large');
        }
        files.push({ path: rel, content });
      }

      return {
        commitSha,
        treeDigest: scanned.treeDigest,
        files,
        existence: inRoot.map((f) => f.rel),
        findings: findings.map((f) =>
          f.file !== undefined && prefix !== '' ? { ...f, file: f.file.slice(prefix.length) } : f,
        ),
      };
    },
  };
}
