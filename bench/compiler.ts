// BM-001 compiler latency and BM-004 planning consistency. Run: pnpm bench:compiler
// Method: in-process compile() calls with performance.now(). BM-001: 50 warm-up calls, then 1,000 measured
// calls per workload (notes-local, notes-aws, synthetic 6-component spec). BM-004: 1,000 compiles of each
// golden case; the run passes only if each case yields exactly one distinct plan digest (null counts as one value).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { compile } from '@cloudforge/compiler';
import type { CompileInput } from '@cloudforge/compiler';
import { parseSpecYaml, normalizeSpec } from '@cloudforge/spec';
import { GOLDEN_CASES, goldenCaseInput, goldenInput } from '../packages/compiler/test/fixtures/contexts.js';
import { ROOT, codeVersion, fmt, machineInfo, say, summarize, utcDate, writeResult } from './lib.js';

const WARMUP = 50;
const MEASURED = 1000;

function syntheticInput(): CompileInput {
  const parsed = parseSpecYaml(readFileSync(path.join(ROOT, 'bench/fixtures/synthetic-6.yaml'), 'utf8'));
  if (!parsed.ok) throw new Error(`synthetic spec is invalid: ${JSON.stringify(parsed.issues)}`);
  return goldenInput(normalizeSpec(parsed.spec), { requestedProfile: 'minimal-cost' });
}

const WORKLOADS: { name: string; input: () => CompileInput }[] = [
  {
    name: 'notes-local',
    input: () =>
      goldenCaseInput({ name: 'notes-local', fixture: 'notes-local.yaml', requestedProfile: 'minimal-cost' }),
  },
  {
    name: 'notes-aws',
    input: () =>
      goldenCaseInput({ name: 'notes-aws', fixture: 'notes-aws.yaml', requestedProfile: 'minimal-cost' }),
  },
  { name: 'synthetic-6-component', input: syntheticInput },
];

function timeCompiles(input: CompileInput): { times: number[]; failed: number; status: string } {
  let failed = 0;
  let status = '';
  for (let i = 0; i < WARMUP; i += 1) compile(input);
  const times: number[] = [];
  for (let i = 0; i < MEASURED; i += 1) {
    const start = performance.now();
    const result = compile(input);
    times.push(performance.now() - start);
    if (!result.ok) failed += 1;
    status = result.ok ? result.document.status : 'rejected';
  }
  return { times, failed, status };
}

function bm001() {
  const rows = [];
  for (const w of WORKLOADS) {
    say(`BM-001 ${w.name}: ${String(WARMUP)} warm-up + ${String(MEASURED)} measured`);
    const { times, failed, status } = timeCompiles(w.input());
    const s = summarize(times);
    rows.push({ workload: w.name, status, failedCompiles: failed, ...s });
    say(`  median ${fmt(s.median)} ms, p95 ${fmt(s.p95)} ms, max ${fmt(s.max)} ms`);
  }
  return rows;
}

function bm004() {
  const rows = [];
  for (const c of GOLDEN_CASES) {
    const input = goldenCaseInput(c);
    const digests = new Map<string, number>();
    let failed = 0;
    for (let i = 0; i < MEASURED; i += 1) {
      const result = compile(input);
      if (!result.ok) {
        failed += 1;
        continue;
      }
      const digest = result.planDigest ?? 'null';
      digests.set(digest, (digests.get(digest) ?? 0) + 1);
    }
    const distinct = digests.size;
    rows.push({
      golden: c.name,
      compiles: MEASURED,
      failedCompiles: failed,
      distinctDigests: distinct,
      pass: distinct === 1 && failed === 0,
      digestCounts: [...digests.values()],
    });
    say(`BM-004 ${c.name}: ${String(distinct)} distinct digest(s) in ${String(MEASURED)} compiles`);
  }
  return rows;
}

const started = new Date().toISOString();
const bm1 = bm001();
const bm4 = bm004();
const pass4 = bm4.every((r) => r.pass);
const result = {
  benchmark: ['BM-001', 'BM-004'],
  startedUtc: started,
  date: utcDate(),
  code: codeVersion(),
  machine: machineInfo(),
  method: {
    bm001: `${String(WARMUP)} warm-up + ${String(MEASURED)} measured compile() calls per workload, performance.now()`,
    bm004: `${String(MEASURED)} compile() calls per golden case; pass means one distinct planDigest and no rejected compile`,
  },
  bm001: bm1,
  bm004: bm4,
  bm004Pass: pass4,
};
const file = writeResult(`${utcDate()}-compiler.json`, result);
say(`wrote ${file}`);
say(`BM-004 release criterion: ${pass4 ? 'PASS' : 'FAIL'}`);
if (!pass4) process.exitCode = 1;
