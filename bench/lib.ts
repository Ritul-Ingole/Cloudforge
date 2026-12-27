// Shared helpers for the benchmark scripts: statistics, machine description and result files.
// Numbers are measurements of one machine on one day. Failed runs stay in every count.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('..', import.meta.url));
export const RESULTS_DIR = path.join(ROOT, 'bench/results');

export type Summary = {
  runs: number;
  median: number;
  p95: number;
  min: number;
  max: number;
  mean: number;
  stddev: number;
};

/** Nearest-rank percentile of a sorted array (p in 0..100). */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return Number.NaN;
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1] as number;
}

export function summarize(values: readonly number[]): Summary {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  const mean = sorted.reduce((sum, v) => sum + v, 0) / n;
  const variance = sorted.reduce((sum, v) => sum + (v - mean) ** 2, 0) / n;
  return {
    runs: n,
    median: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    min: sorted[0] as number,
    max: sorted[n - 1] as number,
    mean,
    stddev: Math.sqrt(variance),
  };
}

const git = (args: string[]): string => {
  try {
    return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
};

/** Commit and tree state, so every result says which code produced it. */
export function codeVersion(): { commit: string; dirty: boolean } {
  return { commit: git(['rev-parse', 'HEAD']), dirty: git(['status', '--porcelain']).length > 0 };
}

/** Hardware and software of the machine. No user names, host names or home paths. */
export function machineInfo(): Record<string, string | number> {
  const cpus = os.cpus();
  return {
    cpu: cpus[0]?.model.trim() ?? 'unknown',
    cores: cpus.length,
    ramGiB: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
    os: `${os.type()} ${os.release()} (${os.arch()})`,
    node: process.version,
  };
}

/**
 * Writes one JSON file under bench/results. The UTC time is added to the name and an existing file is never
 * overwritten, so a later run cannot replace numbers a report cites. Returns the repository-relative path.
 */
export function writeResult(name: string, data: unknown): string {
  mkdirSync(RESULTS_DIR, { recursive: true });
  const time = new Date().toISOString().slice(11, 23).replace(/[:.]/g, '');
  const file = path.join(RESULTS_DIR, name.replace(/\.json$/, `-T${time}Z.json`));
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, { flag: 'wx' });
  return path.relative(ROOT, file);
}

export const utcDate = (): string => new Date().toISOString().slice(0, 10);

export function say(text: string): void {
  process.stdout.write(`[bench] ${text}\n`);
}

export const fmt = (n: number): string => (Number.isFinite(n) ? n.toFixed(3) : 'n/a');
