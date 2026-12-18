/**
 * Writes the golden plan documents `test/golden/<name>.plan.json` (and nothing else; never `test/golden/cost`).
 *
 * Usage: pnpm --filter @cloudforge/compiler exec tsx scripts/update-goldens.ts [--accept]
 *
 * - A missing golden is created.
 * - An existing golden is rewritten only if the compiler, catalog, policy or pricing version stored in it
 *   differs from the current one, or `--accept` is given. A golden that differs with equal versions is a
 *   regression: fix the code, not the goldens. Nothing is written and the exit code is 1.
 * - Goldens are reviewed by hand (COMPILER section 11 for notes-local) and never edited manually. Record
 *   every update and its reason in the task handoff.
 *
 * Dev-only tool: it reads and writes files, so it lives outside `src/`.
 */
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { canonicalJson } from '@cloudforge/core';
import { compile } from '../src/compile.js';
import type { PlanDocument } from '../src/document.js';
import { GOLDEN_CASES, goldenCaseInput } from '../test/fixtures/contexts.js';

const goldenDir = path.resolve(import.meta.dirname, '../test/golden');

export type GoldenFile = { planDigest: string | null; document: PlanDocument };

const VERSION_FIELDS = ['compilerVersion', 'catalogVersion', 'policyVersion', 'pricingVersion'] as const;

export type UpdateDecision =
  | { ok: true; create: string[]; rewrite: string[]; unchanged: string[] }
  | { ok: false; regressions: string[] };

const canonical = (g: GoldenFile): string =>
  canonicalJson({ planDigest: g.planDigest, document: g.document });

/**
 * Decides what to write. Pure. A missing golden (`null`) is created. An equal one is unchanged. A different
 * one is rewritten if one of its four versions changed or `accept` is set; otherwise it is a regression, and
 * then nothing at all is written.
 */
export function decideUpdate(
  existing: Readonly<Record<string, GoldenFile | null>>,
  next: Readonly<Record<string, GoldenFile>>,
  accept: boolean,
): UpdateDecision {
  const create: string[] = [];
  const rewrite: string[] = [];
  const unchanged: string[] = [];
  const regressions: string[] = [];
  for (const name of Object.keys(next).sort()) {
    const after = next[name];
    const before = existing[name] ?? null;
    if (after === undefined) continue;
    if (before === null) create.push(name);
    else if (canonical(before) === canonical(after)) unchanged.push(name);
    else if (accept || VERSION_FIELDS.some((f) => before.document[f] !== after.document[f]))
      rewrite.push(name);
    else regressions.push(name);
  }
  return regressions.length > 0 ? { ok: false, regressions } : { ok: true, create, rewrite, unchanged };
}

async function readGolden(file: string): Promise<GoldenFile | null> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as GoldenFile;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function main(argv: string[]): Promise<number> {
  const accept = argv.includes('--accept');
  const next: Record<string, GoldenFile> = {};
  for (const c of GOLDEN_CASES) {
    const result = compile(goldenCaseInput(c));
    if (!result.ok) throw new Error(`golden ${c.name} did not compile: ${JSON.stringify(result.issues)}`);
    next[c.name] = { planDigest: result.planDigest, document: result.document };
  }
  const existing: Record<string, GoldenFile | null> = {};
  await mkdir(goldenDir, { recursive: true });
  for (const name of Object.keys(next))
    existing[name] = await readGolden(path.join(goldenDir, `${name}.plan.json`));

  const stray = (await readdir(goldenDir)).filter(
    (f) => f.endsWith('.plan.json') && !(f.slice(0, -10) in next),
  );
  if (stray.length > 0) console.warn(`warning: golden files without a case: ${stray.join(', ')}`);

  const decision = decideUpdate(existing, next, accept);
  if (!decision.ok) {
    console.error(`Golden plans differ and no version changed: ${decision.regressions.join(', ')}`);
    console.error(
      'regression: fix the code, not the goldens. (Use --accept only for a deliberate, recorded change.)',
    );
    return 1;
  }
  for (const name of [...decision.create, ...decision.rewrite]) {
    const golden = next[name];
    if (golden !== undefined)
      await writeFile(path.join(goldenDir, `${name}.plan.json`), `${JSON.stringify(golden, null, 2)}\n`);
  }
  console.log(`created: ${decision.create.join(', ') || '-'}`);
  console.log(`rewritten: ${decision.rewrite.join(', ') || '-'}`);
  console.log(`unchanged: ${decision.unchanged.join(', ') || '-'}`);
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
