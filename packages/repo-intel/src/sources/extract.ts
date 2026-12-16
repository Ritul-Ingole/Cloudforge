import { createReadStream } from 'node:fs';
import { mkdir, open, readdir, realpath, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { createGunzip } from 'node:zlib';
import * as tar from 'tar';
import { LIMITS } from './limits.js';
import { SourceError, type Finding } from './types.js';
import { compareUtf8 } from './tree-digest.js';
import { nodeFs, walk } from './walk.js';

export type ExtractLimits = { [K in keyof typeof LIMITS]: number };

type EntryKind = 'file' | 'directory';
type Verdict = { ok: true; kind: EntryKind } | { ok: false; what: string };

// tar entry types that become regular files; everything else except directories is skipped.
const FILE_TYPES = new Set(['File', 'OldFile', 'ContiguousFile']);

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

function openTarStream(file: string, gzip: boolean, limits: ExtractLimits): NodeJS.ReadableStream {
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

/** Pass 1: reads every entry header without writing anything. Enforces limits and collects findings. */
async function inspect(file: string, gzip: boolean, limits: ExtractLimits): Promise<Finding[]> {
  const findings: Finding[] = [];
  let files = 0;
  let bytes = 0;
  await new Promise<void>((resolve, reject) => {
    const input = openTarStream(file, gzip, limits);
    const parser = new tar.Parser({
      onReadEntry(entry) {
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
          if (files > limits.files) fail(new SourceError('REPO_TOO_LARGE', 'Repository has too many files'));
          else if (entry.size > limits.fileBytes)
            fail(new SourceError('REPO_TOO_LARGE', 'A file is too large'));
          else if (bytes > limits.extractedBytes)
            fail(new SourceError('REPO_TOO_LARGE', 'Repository is too large'));
        }
        entry.resume();
      },
    });
    let settled = false;
    function fail(err: unknown): void {
      if (settled) return;
      settled = true;
      (input as NodeJS.ReadableStream & { destroy?: (e?: Error) => void }).destroy?.();
      reject(err instanceof Error ? err : new SourceError('SOURCE_FETCH_FAILED', 'Invalid archive'));
    }
    input.on('error', fail);
    parser.on('error', fail);
    parser.on('end', () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    });
    input.pipe(parser);
  });
  return findings;
}

/** Pass 2: writes the accepted entries with the options of REPO_INTELLIGENCE section 3. */
async function unpack(file: string, gzip: boolean, dest: string, limits: ExtractLimits): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const input = openTarStream(file, gzip, limits);
    const extract = tar.x({
      cwd: dest,
      strip: 1,
      strict: true,
      portable: true,
      // noChmod is deprecated in tar 7 but REPO_INTELLIGENCE section 3 specifies it.
      // eslint-disable-next-line @typescript-eslint/no-deprecated
      noChmod: true,
      filter: (p, entry) => classify(p, 'type' in entry ? entry.type : 'Unsupported').ok,
    });
    let settled = false;
    const done = (err?: unknown): void => {
      if (settled) return;
      settled = true;
      if (err === undefined) resolve();
      else reject(err instanceof Error ? err : new SourceError('SOURCE_FETCH_FAILED', 'Invalid archive'));
    };
    input.on('error', done);
    extract.on('error', done);
    extract.on('close', () => {
      done();
    });
    input.pipe(extract);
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
 * Every extracted file is checked with `realpath` to be inside `dest`. Nothing is executed.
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
