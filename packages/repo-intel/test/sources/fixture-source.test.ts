import { execFileSync } from 'node:child_process';
import { lstat, mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createFixtureSource, LIMITS, type AnalysisInput } from '../../src/index.js';
import { fixturesDir, recordingFs, repoRoot, useTempDirs, writeTree } from './helpers.js';

const posix = process.platform !== 'win32';
const tempDir = useTempDirs();

async function makeFixture(files: Record<string, string>, name = 'case'): Promise<string> {
  const dir = await tempDir();
  await writeTree(path.join(dir, name), files);
  return dir;
}

async function shaOf(dir: string, name = 'case'): Promise<string> {
  return (await createFixtureSource(dir, name).resolve({ type: 'branch', name: 'main' })).commitSha;
}

const expectations = JSON.parse(
  await readFile(path.join(repoRoot, 'fixtures', 'expected', 'expectations.json'), 'utf8'),
) as Record<string, { mustNotContainText: string[] }>;

describe('createFixtureSource: resolve', () => {
  it('returns a deterministic 40-char pseudo-SHA for main and for that SHA as a commit', async () => {
    const source = createFixtureSource(fixturesDir, 'demo-notes');
    const first = await source.resolve({ type: 'branch', name: 'main' });
    const second = await source.resolve({ type: 'branch', name: 'main' });
    expect(first.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(second).toEqual(first);
    expect(await source.resolve({ type: 'commit', name: first.commitSha })).toEqual(first);
  });

  it.each([
    { type: 'branch', name: 'dev' },
    { type: 'branch', name: 'Main' },
    { type: 'pull_request', name: 'main' },
    { type: 'pull_request', name: '1' },
    { type: 'commit', name: 'main' },
    { type: 'commit', name: '0'.repeat(40) },
  ] as const)('rejects $type $name with SOURCE_NOT_FOUND', async (ref) => {
    const source = createFixtureSource(fixturesDir, 'demo-notes');
    await expect(source.resolve(ref)).rejects.toMatchObject({ code: 'SOURCE_NOT_FOUND' });
  });

  it.each(['nope', '../demo-notes', 'Demo-Notes', 'demo_notes', 'demo-notes/api', '', '/etc'])(
    'rejects fixture name %j with SOURCE_NOT_FOUND',
    async (name) => {
      const source = createFixtureSource(fixturesDir, name);
      await expect(source.resolve({ type: 'branch', name: 'main' })).rejects.toMatchObject({
        code: 'SOURCE_NOT_FOUND',
      });
    },
  );

  it('the SHA changes when one byte changes and not when only the directory moves', async () => {
    const one = await makeFixture({ 'a.txt': 'hello', 'b/c.txt': 'x' });
    const copy = await makeFixture({ 'a.txt': 'hello', 'b/c.txt': 'x' });
    const changed = await makeFixture({ 'a.txt': 'hellp', 'b/c.txt': 'x' });
    expect(await shaOf(copy)).toBe(await shaOf(one));
    expect(await shaOf(changed)).not.toBe(await shaOf(one));
  });
});

describe('createFixtureSource: readForAnalysis', () => {
  it('returns cloudforge.yaml and Dockerfile heads only for demo-notes', async () => {
    const source = createFixtureSource(fixturesDir, 'demo-notes');
    const { commitSha } = await source.resolve({ type: 'branch', name: 'main' });
    const input = await source.readForAnalysis(commitSha, '.');
    expect(input.files.map((f) => f.path)).toEqual(['api/Dockerfile', 'cloudforge.yaml', 'web/Dockerfile']);
    expect(input.existence).toEqual([
      'README.md',
      'api/Dockerfile',
      'api/package.json',
      'api/server.mjs',
      'cloudforge.yaml',
      'db/seed.sql',
      'web/Dockerfile',
      'web/package.json',
      'web/public/index.html',
      'web/server.mjs',
    ]);
    expect(input.files.some((f) => f.path.endsWith('.md') || f.path.endsWith('.mjs'))).toBe(false);
    expect(JSON.stringify(input)).not.toContain('Demo Notes');
    expect(input.findings).toEqual([]);
    expect(input.commitSha).toBe(commitSha);
  });

  it('reads package.json at the root of node-single', async () => {
    const source = createFixtureSource(fixturesDir, 'node-single');
    const { commitSha } = await source.resolve({ type: 'branch', name: 'main' });
    const input = await source.readForAnalysis(commitSha, '.');
    expect(input.files.map((f) => f.path)).toEqual(['Dockerfile', 'package.json']);
    expect(input.files.some((f) => f.path === 'server.js')).toBe(false);
  });

  it('never returns malicious README text in contents or finding messages', async () => {
    const source = createFixtureSource(fixturesDir, 'malicious');
    const { commitSha } = await source.resolve({ type: 'branch', name: 'main' });
    const input = await source.readForAnalysis(commitSha, '.');
    const readme = await readFile(path.join(fixturesDir, 'malicious', 'README.md'), 'utf8');
    const phrase = expectations['malicious']?.mustNotContainText[0] ?? '';
    expect(phrase.length).toBeGreaterThan(10);

    expect(input.files.map((f) => f.path)).toEqual(['Dockerfile', 'cloudforge.yaml']);
    expect(input.existence).toContain('README.md');
    for (const file of input.files) {
      expect(file.content).not.toContain(phrase);
      expect(file.content).not.toContain(readme.trim());
    }
    for (const finding of input.findings) {
      expect(finding.message).not.toContain(phrase);
    }
    expect(JSON.stringify(input.findings)).not.toContain(phrase);
  });

  it('returns paths relative to rootPath and rejects an unknown rootPath', async () => {
    const dir = await makeFixture({
      'cloudforge.yaml': 'top',
      'sub/cloudforge.yaml': 'inner',
      'sub/app/Dockerfile': 'FROM x',
      'sub/README.md': 'readme',
    });
    const source = createFixtureSource(dir, 'case');
    const sha = await shaOf(dir);
    const input = await source.readForAnalysis(sha, 'sub');
    expect(input.files).toEqual([
      { path: 'app/Dockerfile', content: 'FROM x' },
      { path: 'cloudforge.yaml', content: 'inner' },
    ]);
    expect(input.existence).toEqual(['README.md', 'app/Dockerfile', 'cloudforge.yaml']);
    await expect(source.readForAnalysis(sha, 'missing')).rejects.toMatchObject({
      code: 'SOURCE_NOT_FOUND',
    });
  });

  it('rejects a commit that does not match the tree', async () => {
    const source = createFixtureSource(fixturesDir, 'demo-notes');
    await expect(source.readForAnalysis('0'.repeat(40), '.')).rejects.toMatchObject({
      code: 'SOURCE_NOT_FOUND',
    });
  });

  it.each(['../x', '/abs', 'a/../../x', 'a\\b', '', '..'])(
    'rejects rootPath %j before any filesystem access',
    async (rootPath) => {
      const { fs, calls } = recordingFs();
      const source = createFixtureSource('/definitely/not/here', 'demo-notes', fs);
      await expect(source.readForAnalysis('0'.repeat(40), rootPath)).rejects.toMatchObject({
        code: 'SOURCE_NOT_FOUND',
      });
      expect(calls).toEqual([]);
    },
  );

  it('does touch the filesystem for a valid rootPath (so the spy above is meaningful)', async () => {
    const { fs, calls } = recordingFs();
    const source = createFixtureSource('/definitely/not/here', 'demo-notes', fs);
    await expect(source.readForAnalysis('0'.repeat(40), '.')).rejects.toMatchObject({
      code: 'SOURCE_NOT_FOUND',
    });
    expect(calls.length).toBeGreaterThan(0);
  });

  it('is case-sensitive: dockerfile and Package.json are not read', async () => {
    const dir = await makeFixture({ dockerfile: 'x', 'Package.json': '{}', 'Dockerfile.dev': 'x' });
    const input = await createFixtureSource(dir, 'case').readForAnalysis(await shaOf(dir), '.');
    expect(input.files).toEqual([]);
    expect(input.existence).toEqual(['Dockerfile.dev', 'Package.json', 'dockerfile']);
  });

  it('reads Dockerfiles down to depth 4 and only the first 200 lines', async () => {
    const lines = Array.from({ length: 300 }, (_, i) => `# line ${String(i + 1)}`).join('\n');
    const dir = await makeFixture({
      'a/b/c/d/Dockerfile': lines,
      'a/b/c/d/e/Dockerfile': 'too deep',
    });
    const input = await createFixtureSource(dir, 'case').readForAnalysis(await shaOf(dir), '.');
    expect(input.files.map((f) => f.path)).toEqual(['a/b/c/d/Dockerfile']);
    const content = input.files[0]?.content ?? '';
    expect(content.split('\n')).toHaveLength(200);
    expect(content.endsWith('# line 200')).toBe(true);
    expect(input.existence).toContain('a/b/c/d/e/Dockerfile');
  });

  it('truncates a file over 256 KiB and adds source.file_truncated', async () => {
    const dir = await makeFixture({
      'package.json': 'x'.repeat(LIMITS.analysisFileBytes + 10),
      'cloudforge.yaml': 'small',
    });
    const input = await createFixtureSource(dir, 'case').readForAnalysis(await shaOf(dir), '.');
    const pkg = input.files.find((f) => f.path === 'package.json');
    expect(pkg?.content).toHaveLength(LIMITS.analysisFileBytes);
    expect(input.findings).toEqual([
      expect.objectContaining({ code: 'source.file_truncated', file: 'package.json' }),
    ]);
    expect(input.files.find((f) => f.path === 'cloudforge.yaml')?.content).toBe('small');
  });

  it('throws REPO_TOO_LARGE when returned contents exceed 2 MiB, not at exactly 2 MiB', async () => {
    const big = 'x'.repeat(LIMITS.analysisFileBytes);
    const eight: Record<string, string> = {};
    for (let i = 0; i < 8; i += 1) eight[`d${String(i)}/Dockerfile`] = big;
    const ok = await makeFixture(eight);
    const input = await createFixtureSource(ok, 'case').readForAnalysis(await shaOf(ok), '.');
    expect(input.files).toHaveLength(8);
    expect(input.files.reduce((n, f) => n + f.content.length, 0)).toBe(LIMITS.analysisTotalBytes);

    const tooBig = await makeFixture({ ...eight, 'd8/Dockerfile': big });
    await expect(
      createFixtureSource(tooBig, 'case').readForAnalysis(await shaOf(tooBig), '.'),
    ).rejects.toMatchObject({ code: 'REPO_TOO_LARGE' });
  });

  it('throws REPO_TOO_LARGE for a fixture with 5001 files', async () => {
    const dir = await tempDir();
    await mkdir(path.join(dir, 'case'));
    await Promise.all(
      Array.from({ length: LIMITS.files + 1 }, (_, i) =>
        writeFile(path.join(dir, 'case', `${String(i)}.txt`), ''),
      ),
    );
    await expect(
      createFixtureSource(dir, 'case').resolve({ type: 'branch', name: 'main' }),
    ).rejects.toMatchObject({ code: 'REPO_TOO_LARGE' });
  });

  describe.skipIf(!posix)('links and special files (created at test time)', () => {
    async function linkedFixture(): Promise<{ dir: string; canary: string }> {
      const dir = await makeFixture({ 'cloudforge.yaml': 'name: x', Dockerfile: 'FROM node' });
      const outside = await tempDir();
      const canary = 'CANARY-7c1d9a';
      await writeFile(path.join(outside, 'secret.txt'), canary);
      const root = path.join(dir, 'case');
      await symlink('/etc', path.join(root, 'link-to-etc'));
      await symlink(path.join(outside, 'secret.txt'), path.join(root, 'package.json'));
      await symlink(path.join(outside, 'secret.txt'), path.join(root, 'compose.yaml'));
      execFileSync('mkfifo', [path.join(root, 'pipe')]);
      return { dir, canary };
    }

    it('T-REPO-05: a symlink to /etc or a canary file is skipped with a finding and never read', async () => {
      const { dir, canary } = await linkedFixture();
      const { fs, calls } = recordingFs();
      const source = createFixtureSource(dir, 'case', fs);
      const { commitSha } = await source.resolve({ type: 'branch', name: 'main' });
      const input: AnalysisInput = await source.readForAnalysis(commitSha, '.');

      expect(JSON.stringify(input)).not.toContain(canary);
      expect(input.files.map((f) => f.path)).toEqual(['Dockerfile', 'cloudforge.yaml']);
      expect(input.existence).toEqual(['Dockerfile', 'cloudforge.yaml']);
      expect(input.findings.map((f) => [f.code, f.file])).toEqual([
        ['source.entry_skipped', 'compose.yaml'],
        ['source.entry_skipped', 'link-to-etc'],
        ['source.entry_skipped', 'package.json'],
        ['source.entry_skipped', 'pipe'],
      ]);
      const root = path.join(dir, 'case');
      for (const name of ['link-to-etc', 'package.json', 'compose.yaml', 'pipe']) {
        const entry = path.join(root, name);
        expect(calls).toContain(`lstat:${entry}`);
        expect(calls.filter((c) => c.endsWith(entry) && !c.startsWith('lstat:'))).toEqual([]);
      }
    });

    it('materialize skips links and special files and copies the rest', async () => {
      const { dir, canary } = await linkedFixture();
      const source = createFixtureSource(dir, 'case');
      const { commitSha } = await source.resolve({ type: 'branch', name: 'main' });
      const dest = path.join(await tempDir(), 'out');
      const info = await source.materialize(commitSha, dest);
      expect(info.fileCount).toBe(2);
      expect(info.findings).toHaveLength(4);
      expect((await readdir(dest)).sort()).toEqual(['Dockerfile', 'cloudforge.yaml']);
      expect(await readFile(path.join(dest, 'Dockerfile'), 'utf8')).not.toContain(canary);
    });
  });
});

describe('createFixtureSource: materialize', () => {
  it('copies regular files, reports the snapshot and strips executable bits', async () => {
    const dir = await makeFixture({ 'a.txt': 'hello', 'b/run.sh': '#!/bin/sh\n' });
    if (posix) {
      const { chmod } = await import('node:fs/promises');
      await chmod(path.join(dir, 'case', 'b', 'run.sh'), 0o755);
    }
    const source = createFixtureSource(dir, 'case');
    const { commitSha } = await source.resolve({ type: 'branch', name: 'main' });
    const dest = path.join(await tempDir(), 'out', 'nested');
    const info = await source.materialize(commitSha, dest);

    expect(info).toMatchObject({ commitSha, fileCount: 2, totalBytes: 15, findings: [] });
    expect(info.treeDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(await readFile(path.join(dest, 'a.txt'), 'utf8')).toBe('hello');
    expect(await readFile(path.join(dest, 'b', 'run.sh'), 'utf8')).toBe('#!/bin/sh\n');
    if (posix) {
      expect((await lstat(path.join(dest, 'b', 'run.sh'))).mode & 0o111).toBe(0);
    }
  });

  it('accepts an existing empty directory', async () => {
    const dir = await makeFixture({ 'a.txt': 'x' });
    const dest = await tempDir();
    const source = createFixtureSource(dir, 'case');
    const info = await source.materialize(await shaOf(dir), dest);
    expect(info.fileCount).toBe(1);
  });

  it('refuses a non-empty destDir with SOURCE_FETCH_FAILED and writes nothing', async () => {
    const dir = await makeFixture({ 'a.txt': 'x' });
    const dest = await tempDir();
    await writeFile(path.join(dest, 'existing.txt'), 'keep');
    const source = createFixtureSource(dir, 'case');
    await expect(source.materialize(await shaOf(dir), dest)).rejects.toMatchObject({
      code: 'SOURCE_FETCH_FAILED',
    });
    expect(await readdir(dest)).toEqual(['existing.txt']);
  });

  it('rejects an unknown commit with SOURCE_NOT_FOUND', async () => {
    const source = createFixtureSource(fixturesDir, 'demo-notes');
    await expect(source.materialize('f'.repeat(40), await tempDir())).rejects.toMatchObject({
      code: 'SOURCE_NOT_FOUND',
    });
  });

  it('materializes demo-notes with a copy that has the same tree digest', async () => {
    const source = createFixtureSource(fixturesDir, 'demo-notes');
    const { commitSha } = await source.resolve({ type: 'branch', name: 'main' });
    const dest = path.join(await tempDir(), 'demo');
    const info = await source.materialize(commitSha, dest);
    expect(info.fileCount).toBe(10);
    const copyRoot = path.dirname(dest);
    const again = createFixtureSource(copyRoot, 'demo');
    expect((await again.resolve({ type: 'branch', name: 'main' })).commitSha).toBe(commitSha);
  });
});
