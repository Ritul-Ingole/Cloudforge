// Must be the first import that reaches the contracts: it adds `.openapi()` to Zod before any schema is created.
import '@cloudforge/contracts/openapi';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '@cloudforge/config';
import { testConfig } from '@cloudforge/test-utils';
import pkg from '../package.json' with { type: 'json' };
import { buildRouteDefs, createRouteParts } from '../src/app.js';
import type { ApiDeps } from '../src/deps.js';
import type { RouteDef } from '../src/http/route.js';
import { buildOpenApiDocument } from '../src/openapi/build.js';
import type { OpenApiDocument } from '../src/openapi/build.js';

/**
 * Generates `apps/api/openapi/openapi.json` from the contracts and the route definitions, or checks that the committed
 * file is current (`--check`). The check also runs `redocly lint` and compares the document with the committed list of
 * operations (`baseline-operations.json`), so the public surface only grows.
 *
 * `--update-baseline` adds new operations to the baseline. It never removes or changes one: that needs a hand edit of
 * the baseline, which shows in the diff.
 *
 * @see docs/architecture/adr/ADR-0006-schema-source-of-truth.md
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const API_DIR = path.resolve(HERE, '..');
export const REPO_ROOT = path.resolve(API_DIR, '..', '..');
export const OPENAPI_FILE = path.join(API_DIR, 'openapi', 'openapi.json');
export const BASELINE_FILE = path.join(API_DIR, 'openapi', 'baseline-operations.json');
export const REDOCLY_CONFIG = path.join(REPO_ROOT, '.redocly.yaml');

const byCodePoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export type BaselineOperation = { operationId: string; method: string; path: string };
export type Baseline = { operations: BaselineOperation[] };

/**
 * A value that answers every property read and every call with itself. Service factories read their ports while they
 * are built (`deps.db.global.sessions`) but call nothing, so this is enough to build the route list.
 */
function stubPort(): unknown {
  const stub: unknown = new Proxy(() => undefined, {
    get: () => stub,
    apply: () => stub,
  });
  return stub;
}

/**
 * The route definitions with stub services. Nothing is mounted and no handler runs, so the services only have to exist.
 * Dev login is forced on because its route is mounted only then, and it is part of the public surface.
 */
export function collectRouteDefs(): RouteDef<unknown, unknown>[] {
  const config = loadConfig('api', testConfig({ AUTH_DEV_LOGIN_ENABLED: 'true', NODE_ENV: 'test' }));
  const port = stubPort();
  const deps = {
    config,
    modelProvider: null,
    githubOAuth: null,
    db: port,
    clock: port,
    logger: port,
    ids: port,
    readiness: port,
    environmentIntents: port,
    environmentIntentService: port,
    sseHub: port,
    repoProvider: port,
    analysisTools: port,
  } as unknown as ApiDeps;
  return buildRouteDefs(deps, createRouteParts(deps));
}

export function buildDocument(
  routes: readonly RouteDef<unknown, unknown>[] = collectRouteDefs(),
): OpenApiDocument {
  return buildOpenApiDocument(routes, { version: pkg.version });
}

/** The exact text of the committed file. */
export function documentText(doc: OpenApiDocument): string {
  return `${JSON.stringify(doc, null, 2)}\n`;
}

export function baselineOf(doc: OpenApiDocument): Baseline {
  const operations: BaselineOperation[] = [];
  for (const [p, item] of Object.entries(doc.paths ?? {})) {
    for (const [method, op] of Object.entries(item)) {
      const operationId = (op as { operationId?: unknown } | null)?.operationId;
      if (typeof operationId === 'string') operations.push({ operationId, method, path: p });
    }
  }
  return { operations: operations.sort((a, b) => byCodePoint(a.operationId, b.operationId)) };
}

export function baselineText(baseline: Baseline): string {
  return `${JSON.stringify(baseline, null, 2)}\n`;
}

/** Problems of a document against the baseline: an operation that is missing or has another method or path. */
export function baselineProblems(baseline: Baseline, doc: OpenApiDocument): string[] {
  const current = new Map(baselineOf(doc).operations.map((o) => [o.operationId, o]));
  const problems: string[] = [];
  for (const old of baseline.operations) {
    const now = current.get(old.operationId);
    if (now === undefined) problems.push(`Operation ${old.operationId} was removed.`);
    else if (now.method !== old.method || now.path !== old.path) {
      problems.push(
        `Operation ${old.operationId} changed from ${old.method.toUpperCase()} ${old.path} to ${now.method.toUpperCase()} ${now.path}.`,
      );
    }
  }
  return problems;
}

/** The baseline plus the operations the document adds. Existing entries are kept exactly as they are. */
export function extendBaseline(baseline: Baseline, doc: OpenApiDocument): Baseline {
  const known = new Set(baseline.operations.map((o) => o.operationId));
  const added = baselineOf(doc).operations.filter((o) => !known.has(o.operationId));
  return {
    operations: [...baseline.operations, ...added].sort((a, b) => byCodePoint(a.operationId, b.operationId)),
  };
}

function readBaseline(file: string): Baseline | null {
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, 'utf8')) as Baseline;
}

/** Drift and baseline problems of a committed document, without the lint step. */
export function checkProblems(opts: {
  committedText: string | null;
  baseline: Baseline | null;
  doc: OpenApiDocument;
}): string[] {
  const problems: string[] = [];
  if (opts.committedText === null) problems.push('apps/api/openapi/openapi.json does not exist.');
  else if (opts.committedText !== documentText(opts.doc)) {
    problems.push('apps/api/openapi/openapi.json is out of date. Run pnpm openapi:generate.');
  }
  if (opts.baseline === null) problems.push('apps/api/openapi/baseline-operations.json does not exist.');
  else problems.push(...baselineProblems(opts.baseline, opts.doc));
  return problems;
}

/** `redocly lint` with the repository configuration. Returns the exit status and the output. */
export function lint(file: string = OPENAPI_FILE): { status: number; output: string } {
  const result = spawnSync('pnpm', ['exec', 'redocly', 'lint', file, '--config', REDOCLY_CONFIG], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    // eslint-disable-next-line no-restricted-properties -- CLI script: the child needs PATH and HOME, and telemetry is turned off
    env: { ...process.env, REDOCLY_TELEMETRY: 'off' },
  });
  return { status: result.status ?? 1, output: `${result.stdout}${result.stderr}` };
}

export type Flags = { check: boolean; updateBaseline: boolean };

/** Accepts `pnpm openapi:generate -- --update-baseline` as well as `--update-baseline`: a bare `--` is skipped. */
export function parseFlags(argv: readonly string[]): Flags {
  const flags: Flags = { check: false, updateBaseline: false };
  for (const arg of argv) {
    if (arg === '--') continue;
    if (arg === '--check') flags.check = true;
    else if (arg === '--update-baseline') flags.updateBaseline = true;
    else throw new Error(`Unknown option ${arg}. Use --check or --update-baseline.`);
  }
  if (flags.check && flags.updateBaseline)
    throw new Error('--check and --update-baseline cannot be combined.');
  return flags;
}

export function main(argv: readonly string[], log: (line: string) => void = console.log): number {
  const flags = parseFlags(argv);
  const doc = buildDocument();
  const baseline = readBaseline(BASELINE_FILE);

  if (flags.check) {
    const committedText = existsSync(OPENAPI_FILE) ? readFileSync(OPENAPI_FILE, 'utf8') : null;
    const problems = checkProblems({ committedText, baseline, doc });
    for (const p of problems) log(`openapi:check: ${p}`);
    if (problems.length > 0) return 1;
    const linted = lint();
    log(linted.output.trimEnd());
    if (linted.status !== 0) {
      log('openapi:check: redocly lint failed.');
      return 1;
    }
    log(`openapi:check: OK (${String(baselineOf(doc).operations.length)} operations)`);
    return 0;
  }

  if (baseline !== null) {
    const problems = baselineProblems(baseline, doc);
    if (problems.length > 0) {
      for (const p of problems) log(`openapi:generate: ${p}`);
      log('Edit apps/api/openapi/baseline-operations.json by hand if the change is intended.');
      return 1;
    }
  }
  if (flags.updateBaseline) {
    const next = extendBaseline(baseline ?? { operations: [] }, doc);
    writeFileSync(BASELINE_FILE, baselineText(next));
    log(`openapi:generate: baseline has ${String(next.operations.length)} operations.`);
  } else if (baseline === null) {
    log('openapi:generate: no baseline yet. Run with --update-baseline once.');
    return 1;
  }
  writeFileSync(OPENAPI_FILE, documentText(doc));
  log(`openapi:generate: wrote ${path.relative(REPO_ROOT, OPENAPI_FILE)}`);
  return 0;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
