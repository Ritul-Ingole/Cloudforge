import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MODULE_CATALOG } from '../../src/index.js';
import { computeModuleDigest, replaceDigestBlock } from '../../scripts/catalog-digests.js';

const repoRoot = path.resolve(import.meta.dirname, '../../../..');
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  vi.restoreAllMocks();
  vi.resetModules();
});
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'cf-digest-'));
  dirs.push(dir);
  return dir;
}
async function writeTree(root: string, files: [string, string | Buffer][]): Promise<void> {
  for (const [rel, content] of files) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), content);
  }
}

/** The documented formula, written out independently of the implementation. */
function expectedDigest(files: [string, string][]): string {
  const sorted = [...files].sort(([a], [b]) =>
    Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')),
  );
  return sha(sorted.map(([rel, content]) => `${rel}\0${sha(content.replaceAll('\r\n', '\n'))}\n`).join(''));
}

describe('catalog content digests: bootstrapping rule', () => {
  it('matches the digest for every module whose source directory exists and has none otherwise', async () => {
    for (const module of MODULE_CATALOG.modules) {
      const dir = module.source === null ? null : path.join(repoRoot, module.source);
      if (dir !== null && existsSync(dir)) {
        expect(MODULE_CATALOG.contentDigests[module.id], module.id).toBe(await computeModuleDigest(dir));
      } else {
        expect(MODULE_CATALOG.contentDigests[module.id], `${module.id} has no directory`).toBeUndefined();
      }
    }
  });

  it('has no digests yet because no module directory exists', () => {
    const existing = MODULE_CATALOG.modules.filter(
      (m) => m.source !== null && existsSync(path.join(repoRoot, m.source)),
    );
    expect(Object.keys(MODULE_CATALOG.contentDigests).sort()).toEqual(existing.map((m) => m.id).sort());
  });
});

describe('computeModuleDigest', () => {
  const files: [string, string][] = [
    ['main.tf', 'resource "x" "this" {}\n'],
    ['variables.tf', 'variable "a" {}\r\nvariable "b" {}\r\n'],
    ['sub/dir/outputs.tf', 'output "o" {}\n'],
    ['z.tf', ''],
  ];

  it('equals the documented formula (known answer)', async () => {
    const dir = await tempDir();
    await writeTree(dir, files);
    expect(await computeModuleDigest(dir)).toBe(expectedDigest(files));
  });

  it('gives the digest of the empty string for an empty directory', async () => {
    expect(await computeModuleDigest(await tempDir())).toBe(sha(''));
  });

  it('does not depend on the order in which files were created', async () => {
    const a = await tempDir();
    const b = await tempDir();
    await writeTree(a, files);
    await writeTree(b, [...files].reverse());
    expect(await computeModuleDigest(a)).toBe(await computeModuleDigest(b));
  });

  it('sorts paths by UTF-8 bytes, not by UTF-16 code units', async () => {
    // U+FF5E is EF BD 9E in UTF-8 and sorts before U+1F600 (F0 9F 98 80); in UTF-16 the order is reversed.
    const odd: [string, string][] = [
      ['\u{1F600}.tf', 'a'],
      ['\uFF5E.tf', 'b'],
      ['a.tf', 'c'],
    ];
    const dir = await tempDir();
    await writeTree(dir, odd);
    expect(await computeModuleDigest(dir)).toBe(expectedDigest(odd));
  });

  it('gives the same digest for CRLF and LF line endings', async () => {
    const lf = await tempDir();
    const crlf = await tempDir();
    await writeTree(lf, [['main.tf', 'a\nb\n']]);
    await writeTree(crlf, [['main.tf', 'a\r\nb\r\n']]);
    expect(await computeModuleDigest(crlf)).toBe(await computeModuleDigest(lf));
    // A lone CR is content, not a line ending.
    const cr = await tempDir();
    await writeTree(cr, [['main.tf', 'a\rb\n']]);
    expect(await computeModuleDigest(cr)).not.toBe(await computeModuleDigest(lf));
  });

  it('ignores .terraform directories at any depth but not other dot files', async () => {
    const plain = await tempDir();
    const withTf = await tempDir();
    await writeTree(plain, files);
    await writeTree(withTf, [...files, ['.terraform/providers/x', 'binary'], ['sub/.terraform/y', 'z']]);
    expect(await computeModuleDigest(withTf)).toBe(await computeModuleDigest(plain));
    await writeTree(withTf, [['.terraformrc', 'x']]);
    expect(await computeModuleDigest(withTf)).not.toBe(await computeModuleDigest(plain));
  });

  it('changes when a file is edited, renamed or added', async () => {
    const dir = await tempDir();
    await writeTree(dir, files);
    const base = await computeModuleDigest(dir);
    await writeFile(path.join(dir, 'z.tf'), 'x');
    const edited = await computeModuleDigest(dir);
    expect(edited).not.toBe(base);
    await writeTree(dir, [['extra.tf', '']]);
    expect(await computeModuleDigest(dir)).not.toBe(edited);
    const renamed = await tempDir();
    await writeTree(
      renamed,
      files.map(([p, c]) => [p === 'z.tf' ? 'y.tf' : p, c]),
    );
    expect(await computeModuleDigest(renamed)).not.toBe(base);
  });

  it('throws for a symlink inside the module instead of skipping it', async () => {
    const dir = await tempDir();
    await writeTree(dir, files);
    await symlink('/etc/hosts', path.join(dir, 'link.tf'));
    await expect(computeModuleDigest(dir)).rejects.toThrow(/link\.tf/);
  });

  it('throws when the module path is a symlink or not a directory', async () => {
    const dir = await tempDir();
    await writeTree(dir, files);
    const link = path.join(await tempDir(), 'module');
    await symlink(dir, link);
    await expect(computeModuleDigest(link)).rejects.toThrow();
    await expect(computeModuleDigest(path.join(dir, 'main.tf'))).rejects.toThrow();
    await expect(computeModuleDigest(path.join(dir, 'missing'))).rejects.toThrow();
  });
});

describe('replaceDigestBlock', () => {
  const source = [
    'export const X = {',
    '  contentDigests: {',
    '    // digests:start',
    '    // digests:end',
    '  },',
    '};',
    '',
  ].join('\n');

  it('writes one sorted line per digest between the markers', () => {
    const out = replaceDigestBlock(source, { 'ld-postgres': 'bb', 'ld-network': 'aa' });
    expect(out).toBe(
      [
        'export const X = {',
        '  contentDigests: {',
        '    // digests:start',
        "    'ld-network': 'aa',",
        "    'ld-postgres': 'bb',",
        '    // digests:end',
        '  },',
        '};',
        '',
      ].join('\n'),
    );
  });

  it('replaces an existing block, is idempotent and can empty the block again', () => {
    const once = replaceDigestBlock(source, { 'ld-network': 'aa' });
    expect(replaceDigestBlock(once, { 'ld-network': 'aa' })).toBe(once);
    expect(replaceDigestBlock(replaceDigestBlock(once, { 'ld-network': 'cc' }), {})).toBe(source);
  });

  it('throws when the markers are missing or in the wrong order', () => {
    expect(() => replaceDigestBlock('const x = 1;', {})).toThrow(/digests:start/);
    expect(() => replaceDigestBlock('// digests:end\n// digests:start\n', {})).toThrow();
  });
});

describe('scripts/catalog-digests.ts', () => {
  it('has no side effects when imported (main only runs for the entry script)', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.resetModules();
    await import('../../scripts/catalog-digests.js');
    expect(log).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });
});
