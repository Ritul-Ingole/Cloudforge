import { createReadStream } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { mkdir, open, readdir, realpath, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';
// `tar/core` has no compression codecs of its own. The main entry adds gzip, brotli and zstd readers to
// every command; this module must not, because the gzip cap below is the only place that inflates.
import * as tar from 'tar/core';
import { LIMITS } from './limits.js';
import { SourceError, type Finding } from './types.js';
import { compareUtf8 } from './tree-digest.js';
import { nodeFs, walk } from './walk.js';

export type ExtractLimits = { [K in keyof typeof LIMITS]: number };

type EntryKind = 'file' | 'directory';
type Verdict = { ok: true; kind: EntryKind } | { ok: false; what: string };

// tar entry types that become regular files; everything else except directories is skipped.
const FILE_TYPES = new Set(['File', 'OldFile', 'ContiguousFile']);

// Every tar archive ends with two zero blocks of 512 bytes. Without them the archive is truncated.
const END_OF_ARCHIVE_BYTES = 1024;

/** Printable, bounded form of an archive path for use in a finding. */
function display(p: string): string {
  // eslint-disable-next-line no-control-regex -- the point is to remove control characters
  const clean = p.replace(/[\u0000-\u001f\u007f]/g, '?');
  return clean.length > 200 ? `${clean.slice(0, 200)}...` : clean;
}

/** Decides from the raw archive path and entry type alone. Used by both passes. */
function classify(rawPath: string, type: string): Verdict {
  const segments = rawPath.split('/');
  if (
    rawPath === '' ||
    rawPath.includes('\0') ||
    rawPath.includes('\\') ||
    rawPath.startsWith('/') ||
    /^[A-Za-z]:/.test(rawPath) ||
    segments.includes('..')
  ) {
    return { ok: false, what: 'unsafe path' };
  }
  if (type === 'Directory') return { ok: true, kind: 'directory' };
  if (FILE_TYPES.has(type)) return { ok: true, kind: 'file' };
  if (type === 'SymbolicLink') return { ok: false, what: 'symbolic link' };
  if (type === 'Link') return { ok: false, what: 'hard link' };
  return { ok: false, what: 'special file' };
}

/** Same as the first segment strip: the path shown in findings, relative to the repository root. */
function stripped(rawPath: string): string {
  const rest = rawPath
    .split('/')
    .slice(1)
    .filter((s) => s !== '' && s !== '.')
    .join('/');
  return rest === '' ? rawPath : rest;
}

async function isGzip(file: string): Promise<boolean> {
  const handle = await open(file, 'r');
  try {
    const head = Buffer.alloc(2);
    const { bytesRead } = await handle.read(head, 0, 2, 0);
    return bytesRead === 2 && head[0] === 0x1f && head[1] === 0x8b;
  } finally {
    await handle.close();
  }
}

/** Passes bytes through and fails with REPO_TOO_LARGE once more than `cap` have been seen. */
function capBytes(cap: number, message: string): Transform {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _enc, done) {
      seen += chunk.length;
      if (seen > cap) done(new SourceError('REPO_TOO_LARGE', message));
      else done(null, chunk);
    },
  });
}

function openTarStream(file: string, gzip: boolean, limits: ExtractLimits): Readable {
  const source = createReadStream(file);
  if (!gzip) return source;
  // Decompressed output is capped (gzip bomb defense): entry data up to the extracted limit plus
  // generous per-entry header and padding overhead. Skipped entries count against the cap too.
  const cap = limits.extractedBytes + (limits.files + 1) * 4096 + 1_048_576;
  const gunzip = createGunzip();
  const capped = capBytes(cap, 'Archive expands too much');
  source.on('error', (err) => gunzip.destroy(err));
  gunzip.on('error', (err) => capped.destroy(err));
  return source.pipe(gunzip).pipe(capped);
}

/**
 * Checks the decompressed tar bytes as they pass to the parser (both passes read through this).
 * - Input that starts with gzip magic is refused. The tar reader inflates such input by itself, with no
 *   cap, so a nested gzip inside the archive would bypass the cap above.
 * - Input must end with the two zero blocks of the end-of-archive marker. Without them the archive is
 *   truncated, and tar would accept a cut at an entry boundary as a complete archive.
 */
async function* guarded(source: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  let head = Buffer.alloc(0);
  let checked = false;
  let tail = Buffer.alloc(0);
  const keepTail = (chunk: Uint8Array): void => {
    tail = Buffer.concat([tail, chunk]).subarray(-END_OF_ARCHIVE_BYTES);
  };
  for await (const chunk of source) {
    if (!checked) {
      head = Buffer.concat([head, chunk]);
      if (head.length < 2) continue;
      checked = true;
      if (head[0] === 0x1f && head[1] === 0x8b) {
        throw new SourceError('SOURCE_FETCH_FAILED', 'Archive contains a nested compressed stream');
      }
      keepTail(head);
      yield head;
      continue;
    }
    keepTail(chunk);
    yield chunk;
  }
  if (!checked && head.length > 0) {
    keepTail(head);
    yield head;
  }
  const complete = tail.length === END_OF_ARCHIVE_BYTES && tail.every((byte) => byte === 0);
  if (!complete) throw new SourceError('SOURCE_FETCH_FAILED', 'Archive is truncated');
}

/** Pass 1: reads every entry header without writing anything. Enforces limits and collects findings. */
async function inspect(file: string, gzip: boolean, limits: ExtractLimits): Promise<Finding[]> {
  const findings: Finding[] = [];
  let files = 0;
  let bytes = 0;
  // The pull parser reads headers and skips bodies itself. It never decompresses.
  const parser = new tar.Parser({ strict: true });
  const drain = (): void => {
    for (let event = parser.next(); event !== undefined; event = parser.next()) {
      if (event.type !== 'entry') continue;
      const { entry } = event;
      const verdict = classify(entry.path, entry.type);
      if (!verdict.ok) {
        const shown = display(stripped(entry.path));
        findings.push({
          code: 'source.entry_skipped',
          severity: 'warning',
          message: `Skipped ${verdict.what}: ${shown}`,
          file: shown,
        });
      } else if (verdict.kind === 'file') {
        files += 1;
        bytes += entry.size;
        if (files > limits.files) throw new SourceError('REPO_TOO_LARGE', 'Repository has too many files');
        if (entry.size > limits.fileBytes) throw new SourceError('REPO_TOO_LARGE', 'A file is too large');
        if (bytes > limits.extractedBytes) throw new SourceError('REPO_TOO_LARGE', 'Repository is too large');
      }
    }
  };
  for await (const chunk of guarded(openTarStream(file, gzip, limits))) {
    parser.push(chunk);
    drain();
  }
  parser.end();
  drain();
  return findings;
}

/** Pass 2: writes the accepted entries with the options of REPO_INTELLIGENCE section 3. */
async function unpack(file: string, gzip: boolean, dest: string, limits: ExtractLimits): Promise<void> {
  await tar.x({
    cwd: dest,
    // tar/core needs the filesystem passed in. Only the promises API is used.
    fs: fsPromises,
    strip: 1,
    strict: true,
    input: guarded(openTarStream(file, gzip, limits)),
    // Entry types and paths are checked here before tar writes anything. Modes are not changed by tar,
    // so each file keeps the mode in the archive, as masked by the process umask on open.
    filter: (p, entry) => classify(p, entry.type).ok,
  });
}

async function clearDir(dir: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  await Promise.all(names.map((n) => rm(path.join(dir, n), { recursive: true, force: true })));
}

/**
 * Extracts a (gzipped) tar archive into `dest` and returns what was written.
 * Entries with absolute paths, `..` segments, backslashes, links, devices or FIFOs are skipped with
 * a `source.entry_skipped` finding. Exceeding a limit throws REPO_TOO_LARGE and leaves `dest` empty.
 * Only gzip is decompressed, by this module and under its byte cap. Input in any other compression
 * format (zstd, brotli), a nested gzip stream, or a truncated archive gives SOURCE_FETCH_FAILED and
 * leaves `dest` empty. Every extracted file is checked with `realpath` to be inside `dest`. Nothing is executed.
 */
export async function extractTarballSafely(
  file: string,
  dest: string,
  limits: ExtractLimits = LIMITS,
): Promise<{ fileCount: number; totalBytes: number; findings: Finding[] }> {
  let archiveSize: number;
  try {
    archiveSize = (await stat(file)).size;
  } catch {
    throw new SourceError('SOURCE_NOT_FOUND', 'Archive not found');
  }
  if (archiveSize > limits.archiveBytes) throw new SourceError('REPO_TOO_LARGE', 'Archive is too large');
  await mkdir(dest, { recursive: true, mode: 0o700 });

  try {
    const gzip = await isGzip(file);
    const findings = await inspect(file, gzip, limits);
    await unpack(file, gzip, dest, limits);

    const walked = await walk(dest, nodeFs);
    // Links cannot be created by this extraction; if one appears anyway, remove it.
    for (const f of walked.findings)
      if (f.file !== undefined) await rm(path.join(dest, f.file), { force: true, recursive: true });
    const realDest = await realpath(dest);
    for (let i = 0; i < walked.files.length; i += 64) {
      await Promise.all(
        walked.files.slice(i, i + 64).map(async (entry) => {
          const real = await realpath(entry.abs);
          if (real !== realDest && !real.startsWith(realDest + path.sep)) {
            throw new SourceError('SOURCE_FETCH_FAILED', 'Extracted path escaped the destination');
          }
        }),
      );
    }
    findings.push(...walked.findings);
    findings.sort((a, b) => compareUtf8(a.file ?? '', b.file ?? ''));
    return { fileCount: walked.files.length, totalBytes: walked.totalBytes, findings };
  } catch (err) {
    await clearDir(dest);
    if (err instanceof SourceError) throw err;
    throw new SourceError('SOURCE_FETCH_FAILED', 'Archive could not be extracted');
  }
}
