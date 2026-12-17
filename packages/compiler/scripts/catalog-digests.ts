/**
 * Prints (and with `--write` stores) the content digest of every catalog module whose Terraform
 * directory exists. Run: pnpm catalog:digests [-- --write]
 *
 * Dev-only tool: it reads the file system, so it lives outside `src/` (the compiler package itself
 * is pure). Importing this file has no side effects; `main` only runs when it is the entry script.
 *
 * @see docs/specs/MODULE_CATALOG.md#1-metadata-format
 */
import { lstat, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { sha256Hex } from '@cloudforge/core';
import { MODULE_CATALOG } from '../src/catalog/catalog.js';

const repoRoot = path.resolve(import.meta.dirname, '../../..');
const catalogFile = path.join(import.meta.dirname, '../src/catalog/catalog.ts');

/** Directories named like this are skipped at any depth (Terraform working data, never part of a module). */
const IGNORED_DIRECTORY = '.terraform';

const utf8Order = (a: string, b: string) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));

async function listFiles(dir: string, prefix: string, out: string[]): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      if (entry.name !== IGNORED_DIRECTORY) await listFiles(path.join(dir, entry.name), relative, out);
    } else if (entry.isFile()) {
      out.push(relative);
    } else {
      throw new Error(`Not a regular file or directory: ${relative}`);
    }
  }
}

/** Turns every CRLF into LF without touching any other byte. */
function normalizeLineEndings(content: Buffer): Buffer {
  return Buffer.from(content.toString('latin1').replaceAll('\r\n', '\n'), 'latin1');
}

/**
 * SHA-256 (hex) over the concatenation, for the files of `dir` sorted by the UTF-8 bytes of their
 * relative path (forward slashes), of `relativePath + "\0" + sha256Hex(content with CRLF as LF) + "\n"`.
 * Directories named `.terraform` are skipped. Symlinks and other non-regular files throw an error.
 */
export async function computeModuleDigest(dir: string): Promise<string> {
  if (!(await lstat(dir)).isDirectory()) throw new Error(`Not a directory: ${dir}`);
  const files: string[] = [];
  await listFiles(dir, '', files);
  files.sort(utf8Order);
  let combined = '';
  for (const relative of files) {
    const content = normalizeLineEndings(await readFile(path.join(dir, relative)));
    combined += `${relative}\0${sha256Hex(content)}\n`;
  }
  return sha256Hex(combined);
}

const START = '// digests:start';
const END = '// digests:end';

/** Replaces the text between the digest markers in `catalog.ts` with one line per digest. */
export function replaceDigestBlock(source: string, digests: Record<string, string>): string {
  const start = source.indexOf(START);
  const end = source.indexOf(END);
  if (start < 0 || end < start) throw new Error(`catalog.ts needs "${START}" before "${END}"`);
  const lineStart = source.lastIndexOf('\n', start) + 1;
  const indent = source.slice(lineStart, start);
  const lines = Object.keys(digests)
    .sort(utf8Order)
    .map((id) => `${indent}'${id}': '${digests[id] ?? ''}',\n`);
  return `${source.slice(0, start)}${START}\n${lines.join('')}${indent}${source.slice(end)}`;
}

async function exists(dir: string): Promise<boolean> {
  try {
    await lstat(dir);
    return true;
  } catch (error) {
    if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

/** Prints one line per module and, with `--write`, stores the digests of modules whose directory exists. */
export async function main(argv: readonly string[]): Promise<void> {
  const digests: Record<string, string> = {};
  for (const module of MODULE_CATALOG.modules) {
    // Simulated modules have no source directory, so there is never one to digest.
    const dir = module.source === null ? null : path.join(repoRoot, module.source);
    if (dir === null || !(await exists(dir))) {
      console.log(`${module.id}: no module directories yet`);
      continue;
    }
    digests[module.id] = await computeModuleDigest(dir);
    console.log(`${module.id}: ${digests[module.id] ?? ''}`);
  }
  if (argv.includes('--write')) {
    await writeFile(catalogFile, replaceDigestBlock(await readFile(catalogFile, 'utf8'), digests));
    console.log(`updated ${path.relative(repoRoot, catalogFile)}`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
