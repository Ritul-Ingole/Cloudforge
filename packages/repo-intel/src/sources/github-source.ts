import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex } from '@cloudforge/core';
import { normalizeRelativePath } from '@cloudforge/spec';
import { GithubError } from '../github/errors.js';
import type { GitHubClient } from '../github/client.js';
import { extractTarballSafely } from './extract.js';
import { DOCKERFILE_MAX_LINES, LIMITS } from './limits.js';
import { isAllowlistedForAnalysis, safeJoin } from './paths.js';
import { compareUtf8, computeTreeDigest } from './tree-digest.js';
import {
  SourceError,
  type AnalysisInput,
  type Finding,
  type RepoRef,
  type RepoSource,
  type SnapshotInfo,
} from './types.js';
import { nodeFs, walk, type SourceFs, type WalkEntry } from './walk.js';

const COMMIT_SHA = /^[0-9a-f]{40}$/;

type HashedEntry = WalkEntry & { sha256: string };
type Tree = { files: HashedEntry[]; totalBytes: number; treeDigest: string; findings: Finding[] };

function toSourceError(err: unknown): SourceError {
  if (err instanceof SourceError) return err;
  if (err instanceof GithubError && err.code === 'NOT_FOUND')
    return new SourceError('SOURCE_NOT_FOUND', 'Not found');
  return new SourceError('SOURCE_FETCH_FAILED', 'Could not fetch the repository');
}

/**
 * Repository source backed by the GitHub client. Each call downloads the tarball for the commit
 * into a private temporary directory under `workDir`, extracts it safely, reads it with the same
 * walker, allowlist and tree digest as the fixture source, and always removes the temporary
 * directory. `fs` is only for tests.
 */
export function createGithubSource(
  client: GitHubClient,
  installationId: number,
  fullName: string,
  workDir: string,
  fs: SourceFs = nodeFs,
): RepoSource {
  async function withTree<T>(commitSha: string, use: (tree: Tree, root: string) => Promise<T>): Promise<T> {
    if (!COMMIT_SHA.test(commitSha)) throw new SourceError('SOURCE_NOT_FOUND', 'Unknown commit');
    let tmp: string | undefined;
    try {
      await mkdir(workDir, { recursive: true, mode: 0o700 });
      tmp = await mkdtemp(path.join(workDir, 'gh-'));
      const archive = path.join(tmp, 'archive.tgz');
      const root = path.join(tmp, 'tree');
      await client.downloadTarball(installationId, fullName, commitSha, archive, LIMITS.archiveBytes);
      const extracted = await extractTarballSafely(archive, root);
      await rm(archive, { force: true });

      const walked = await walk(root, fs);
      const files: HashedEntry[] = [];
      for (const entry of walked.files) {
        files.push({ ...entry, sha256: sha256Hex(await fs.readFile(entry.abs)) });
      }
      const findings = [...extracted.findings, ...walked.findings].sort((a, b) =>
        compareUtf8(a.file ?? '', b.file ?? ''),
      );
      const treeDigest = computeTreeDigest(files.map((f) => ({ path: f.path, sha256: f.sha256 })));
      return await use({ files, totalBytes: walked.totalBytes, treeDigest, findings }, root);
    } catch (err) {
      throw toSourceError(err);
    } finally {
      if (tmp !== undefined) await rm(tmp, { recursive: true, force: true });
    }
  }

  return {
    async resolve(ref: RepoRef) {
      try {
        return await client.resolveRef(installationId, fullName, ref);
      } catch (err) {
        throw toSourceError(err);
      }
    },

    async materialize(commitSha: string, destDir: string): Promise<SnapshotInfo> {
      return withTree(commitSha, async (tree) => {
        // Safe default (not in the spec): never write into a directory that already has content.
        try {
          if ((await readdir(destDir)).length > 0) {
            throw new SourceError('SOURCE_FETCH_FAILED', 'Destination directory is not empty');
          }
        } catch (err) {
          if (err instanceof SourceError) throw err;
          if ((err as { code?: unknown }).code !== 'ENOENT') throw err;
        }
        await fs.mkdir(destDir);
        for (const entry of tree.files) {
          const target = safeJoin(destDir, entry.path);
          if (target === null) throw new SourceError('SOURCE_FETCH_FAILED', 'Unsafe path in snapshot');
          await fs.mkdir(path.dirname(target));
          await fs.writeFile(target, await fs.readFile(entry.abs));
        }
        return {
          commitSha,
          fileCount: tree.files.length,
          totalBytes: tree.totalBytes,
          treeDigest: tree.treeDigest,
          findings: tree.findings,
        };
      });
    },

    async readForAnalysis(commitSha: string, rootPath: string): Promise<AnalysisInput> {
      // Validated first: a bad rootPath must not cause any network or filesystem access.
      const normalized = normalizeRelativePath(rootPath);
      if (!normalized.ok) throw new SourceError('SOURCE_NOT_FOUND', 'Invalid root path');
      const prefix = normalized.path === '.' ? '' : `${normalized.path}/`;

      return withTree(commitSha, async (tree) => {
        const inRoot = tree.files
          .filter((f) => f.path.startsWith(prefix))
          .map((f) => ({ entry: f, rel: f.path.slice(prefix.length) }));
        if (prefix !== '' && inRoot.length === 0) {
          throw new SourceError('SOURCE_NOT_FOUND', 'Root path not found');
        }

        const findings: Finding[] = tree.findings.filter((f) => f.file?.startsWith(prefix) ?? false);
        const files: { path: string; content: string }[] = [];
        let returnedBytes = 0;
        for (const { entry, rel } of inRoot) {
          if (!isAllowlistedForAnalysis(rel)) continue;
          let text: Buffer = Buffer.from(await fs.readFile(entry.abs));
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
          treeDigest: tree.treeDigest,
          files,
          existence: inRoot.map((f) => f.rel),
          findings: findings.map((f) =>
            f.file !== undefined && prefix !== '' ? { ...f, file: f.file.slice(prefix.length) } : f,
          ),
        };
      });
    },
  };
}
