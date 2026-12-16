import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createFixtureSource,
  createGithubClient,
  createGithubSource,
  walk,
  nodeFs,
  type GitHubClient,
  type RepoSource,
} from '../../src/index.js';
import { buildTar, createFakeGithubServer, type FakeGithub, type TarEntry } from '../helpers/test-utils.js';
import { fixturesDir, useTempDirs, writeTree } from './helpers.js';

const posix = process.platform !== 'win32';
const SHA = 'c'.repeat(40);
const FULL_NAME = 'octo-org/repo-1';
const TOP = 'octo-org-repo-1-cccccc';

const privateKeyPem = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
}).privateKey;

let fake: FakeGithub;
let client: GitHubClient;
const tempDir = useTempDirs();

beforeAll(async () => {
  fake = await createFakeGithubServer();
});
afterAll(async () => {
  await fake.close();
});
beforeEach(() => {
  fake.requests.length = 0;
  fake.clearRoutes();
  fake.state.tarballs = {};
  fake.state.branches = { [FULL_NAME]: [{ name: 'main', sha: SHA }] };
  fake.state.pulls = { [FULL_NAME]: [{ number: 3, title: 'T', headSha: SHA, headRef: 'x' }] };
  client = createGithubClient({
    appId: '1',
    slug: 'cf',
    clientId: 'id',
    clientSecret: 'secret',
    privateKeyPem,
    baseUrl: fake.url,
    oauthBaseUrl: fake.url,
    timeoutMs: 2000,
  });
});

async function treeEntries(dir: string): Promise<TarEntry[]> {
  const walked = await walk(dir, nodeFs);
  const entries: TarEntry[] = [{ name: `${TOP}/`, type: 'dir' }];
  for (const f of walked.files) {
    entries.push({ name: `${TOP}/${f.path}`, content: await readFile(f.abs) });
  }
  return entries;
}

async function githubSource(
  entries: TarEntry[],
  c: GitHubClient = client,
): Promise<{ source: RepoSource; workDir: string }> {
  fake.state.tarballs[SHA] = buildTar(entries, { gzip: true });
  const workDir = path.join(await tempDir(), 'work');
  return { source: createGithubSource(c, 11, FULL_NAME, workDir), workDir };
}

describe('createGithubSource', () => {
  it('resolves branch, pull request and commit refs through the client', async () => {
    const { source } = await githubSource([]);
    expect(await source.resolve({ type: 'branch', name: 'main' })).toEqual({ commitSha: SHA });
    expect(await source.resolve({ type: 'pull_request', name: '3' })).toEqual({ commitSha: SHA });
    expect(await source.resolve({ type: 'commit', name: SHA })).toEqual({ commitSha: SHA });
    await expect(source.resolve({ type: 'branch', name: 'gone' })).rejects.toMatchObject({
      name: 'SourceError',
      code: 'SOURCE_NOT_FOUND',
    });
  });

  describe.each(['demo-notes', 'node-single', 'compose-basic', 'malicious', 'too-many-services'])(
    'equivalence with the fixture source: %s',
    (name) => {
      it.each(['.'])('readForAnalysis(%s) gives the same files, existence and findings', async (rootPath) => {
        const { source } = await githubSource(await treeEntries(path.join(fixturesDir, name)));
        const fromGithub = await source.readForAnalysis(SHA, rootPath);
        const fixture = createFixtureSource(fixturesDir, name);
        const { commitSha } = await fixture.resolve({ type: 'branch', name: 'main' });
        const fromFixture = await fixture.readForAnalysis(commitSha, rootPath);

        expect(fromGithub.commitSha).toBe(SHA);
        expect(fromFixture.commitSha).toBe(commitSha);
        expect(fromGithub.files).toEqual(fromFixture.files);
        expect(fromGithub.existence).toEqual(fromFixture.existence);
        expect(fromGithub.findings).toEqual(fromFixture.findings);
        expect(fromGithub.treeDigest).toBe(fromFixture.treeDigest);
      });
    },
  );

  it.skipIf(!posix)(
    'gives the same result as the fixture source for a tree with links, truncation, subdirectories and long Dockerfiles',
    async () => {
      const dir = await tempDir();
      const files = {
        'cloudforge.yaml': 'name: x',
        'package.json': 'p'.repeat(300_000),
        'README.md': 'ignore me',
        'sub/compose.yaml': 'services: {}',
        'sub/app/Dockerfile': Array.from({ length: 250 }, (_, i) => `# ${String(i)}`).join('\n'),
        'sub/deep/a/b/c/Dockerfile': 'FROM x',
        'sub/deep/a/b/c/d/Dockerfile': 'too deep',
      };
      await writeTree(path.join(dir, 'case'), files);
      const entries: TarEntry[] = [
        { name: `${TOP}/`, type: 'dir' },
        ...Object.entries(files).map(([name, content]) => ({ name: `${TOP}/${name}`, content })),
        { name: `${TOP}/link-to-etc`, type: 'symlink', linkname: '/etc' },
        { name: `${TOP}/sub/pipe`, type: 'fifo' },
      ];
      await symlink('/etc', path.join(dir, 'case', 'link-to-etc'));
      execFileSync('mkfifo', [path.join(dir, 'case', 'sub', 'pipe')]);
      const { source } = await githubSource(entries);
      const fixture = createFixtureSource(dir, 'case');
      const { commitSha } = await fixture.resolve({ type: 'branch', name: 'main' });
      for (const rootPath of ['.', 'sub']) {
        const a = await source.readForAnalysis(SHA, rootPath);
        const b = await fixture.readForAnalysis(commitSha, rootPath);
        expect(a.files).toEqual(b.files);
        expect(a.existence).toEqual(b.existence);
        expect(a.findings).toEqual(b.findings);
        expect(a.treeDigest).toBe(b.treeDigest);
        expect(a.findings.some((f) => f.code === 'source.file_truncated' || rootPath === 'sub')).toBe(true);
      }
    },
  );

  it('rejects a bad rootPath before any network or filesystem access', async () => {
    const { source, workDir } = await githubSource([]);
    for (const rootPath of ['../x', '/abs', 'a\\b', '', 'a/../../x']) {
      await expect(source.readForAnalysis(SHA, rootPath)).rejects.toMatchObject({ code: 'SOURCE_NOT_FOUND' });
    }
    expect(fake.requests).toEqual([]);
    await expect(lstat(workDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects a malformed commit SHA before any request', async () => {
    const { source } = await githubSource([]);
    await expect(source.readForAnalysis('main', '.')).rejects.toMatchObject({ code: 'SOURCE_NOT_FOUND' });
    await expect(source.materialize('../x', '/tmp/never')).rejects.toMatchObject({
      code: 'SOURCE_NOT_FOUND',
    });
    expect(fake.requests).toEqual([]);
  });

  it('skips malicious archive entries with findings and removes its temporary files', async () => {
    const { source, workDir } = await githubSource([
      { name: `${TOP}/`, type: 'dir' },
      { name: `${TOP}/cloudforge.yaml`, content: 'name: x' },
      { name: '../escape.txt', content: 'evil' },
      { name: `${TOP}/link`, type: 'symlink', linkname: '/etc' },
    ]);
    const input = await source.readForAnalysis(SHA, '.');
    expect(input.files.map((f) => f.path)).toEqual(['cloudforge.yaml']);
    expect(input.findings.map((f) => f.code)).toEqual(['source.entry_skipped', 'source.entry_skipped']);
    expect(await readdir(workDir)).toEqual([]);
    expect(await readdir(path.dirname(workDir))).toEqual(['work']);
  });

  it('materialize copies regular files only, without executable bits, and returns the snapshot', async () => {
    const { source, workDir } = await githubSource([
      { name: `${TOP}/`, type: 'dir' },
      { name: `${TOP}/run.sh`, content: '#!/bin/sh\n', mode: 0o755 },
      { name: `${TOP}/sub/a.txt`, content: 'hello' },
      { name: `${TOP}/link`, type: 'symlink', linkname: '/etc' },
    ]);
    const dest = path.join(await tempDir(), 'out');
    const info = await source.materialize(SHA, dest);
    expect(info).toMatchObject({ commitSha: SHA, fileCount: 2, totalBytes: 15 });
    expect(info.treeDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(info.findings).toEqual([expect.objectContaining({ code: 'source.entry_skipped', file: 'link' })]);
    expect((await readdir(dest)).sort()).toEqual(['run.sh', 'sub']);
    expect(await readFile(path.join(dest, 'sub', 'a.txt'), 'utf8')).toBe('hello');
    if (posix) expect((await lstat(path.join(dest, 'run.sh'))).mode & 0o111).toBe(0);
    expect(await readdir(workDir)).toEqual([]);
  });

  it('materialize refuses a non-empty destDir', async () => {
    const { source, workDir } = await githubSource([{ name: `${TOP}/a.txt`, content: 'x' }]);
    const dest = await tempDir();
    await mkdir(path.join(dest, 'sub'));
    await writeFile(path.join(dest, 'sub', 'keep.txt'), 'keep');
    await expect(source.materialize(SHA, dest)).rejects.toMatchObject({ code: 'SOURCE_FETCH_FAILED' });
    expect(await readFile(path.join(dest, 'sub', 'keep.txt'), 'utf8')).toBe('keep');
    expect(await readdir(workDir)).toEqual([]);
  });

  describe('failures', () => {
    it('maps a missing commit to SOURCE_NOT_FOUND', async () => {
      const { source } = await githubSource([]);
      await expect(source.readForAnalysis('d'.repeat(40), '.')).rejects.toMatchObject({
        code: 'SOURCE_NOT_FOUND',
      });
    });

    it('maps rate limiting and outages to SOURCE_FETCH_FAILED with a fixed message', async () => {
      const { source, workDir } = await githubSource([{ name: `${TOP}/a.txt`, content: 'x' }]);
      fake.route('GET', /\/tarball\//, { status: 429, json: { message: 'slow down ghs_secret' } });
      const error = await source.readForAnalysis(SHA, '.').catch((e: unknown) => e);
      expect(error).toMatchObject({ name: 'SourceError', code: 'SOURCE_FETCH_FAILED' });
      expect((error as Error).message).not.toContain('ghs_');
      fake.clearRoutes();
      fake.route('GET', /\/tarball\//, { status: 502, json: {} });
      await expect(source.readForAnalysis(SHA, '.')).rejects.toMatchObject({ code: 'SOURCE_FETCH_FAILED' });
      expect(await readdir(workDir)).toEqual([]);
    });

    it('maps an oversize archive to REPO_TOO_LARGE and removes partial files', async () => {
      const small: GitHubClient = {
        ...client,
        downloadTarball: (i, f, s, d) => client.downloadTarball(i, f, s, d, 200),
      };
      const { source, workDir } = await githubSource(
        [{ name: `${TOP}/big.bin`, content: randomBytes(5000) }],
        small,
      );
      await expect(source.readForAnalysis(SHA, '.')).rejects.toMatchObject({ code: 'REPO_TOO_LARGE' });
      expect(await readdir(workDir)).toEqual([]);
    });

    it('maps a corrupt archive to SOURCE_FETCH_FAILED and removes temporary files', async () => {
      const { source, workDir } = await githubSource([]);
      fake.state.tarballs[SHA] = Buffer.concat([Buffer.from([0x1f, 0x8b]), Buffer.from('junk')]);
      await expect(source.readForAnalysis(SHA, '.')).rejects.toMatchObject({ code: 'SOURCE_FETCH_FAILED' });
      expect(await readdir(workDir)).toEqual([]);
    });
  });
});
