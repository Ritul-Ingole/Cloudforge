import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assembleCompileInput } from '@cloudforge/application';
import { compile } from '@cloudforge/compiler';
import type { CompileInput } from '@cloudforge/compiler';
import { DEFAULT_ORG_POLICY, TargetConfigSchema } from '@cloudforge/contracts';
import type { AnalysisResult } from '@cloudforge/contracts';
import { systemClock } from '@cloudforge/core';
import { analyzeSnapshot, createFixtureSource } from '@cloudforge/repo-intel';
import { buildArchitectContext, fitToTokenBudget } from '../src/architect/context.js';
import { runArchitectPipeline } from '../src/architect/pipeline.js';
import { computeCaseKey } from '../src/case-key.js';
import { serializeDiagnosisInput } from '../src/diagnostics/input.js';
import type { DiagnosisInput } from '../src/diagnostics/input.js';
import { runDiagnosticsPipeline } from '../src/diagnostics/pipeline.js';
import { createModelProvider } from '../src/provider.js';
import type { MockResponseTable, ModelProvider } from '../src/provider.js';
import {
  HarnessError,
  loadArchitectCases,
  loadDiagnosticsCases,
  type ArchitectCase,
  type DiagnosticsCase,
} from './cases-schema.js';
import { formatTable, summarize, writeReport } from './report.js';
import type { CaseResult, EvalReport } from './report.js';
import { scoreArchitect, scoreDiagnostics } from './score.js';

/**
 * The AI evaluation harness (AI.md section 8, `pnpm test:ai-eval`). It runs every case of both datasets through the
 * real pipelines with the selected provider and scores the outcome. With the mock provider the run fails unless every
 * case matches. With `--provider bedrock` it reports measured metrics without thresholds, and it refuses to start
 * without live configuration and a valid approval record.
 */

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const ENVIRONMENT = { id: '00000000-0000-4000-8000-000000000002', name: 'proposal-preview' };
const ZERO_SHA = '0'.repeat(40);
const SECRET_NAMES = ['demo-api-token'];

const TARGETS: Record<string, CompileInput['target']> = {
  local: {
    id: '00000000-0000-4000-8000-0000000000a1',
    name: 'local',
    kind: 'local_docker',
    enabled: true,
    configVersion: 1,
    config: TargetConfigSchema.parse({ kind: 'local_docker' }),
  },
  sim: {
    id: '00000000-0000-4000-8000-0000000000a2',
    name: 'sim',
    kind: 'simulated',
    enabled: true,
    configVersion: 1,
    config: TargetConfigSchema.parse({ kind: 'simulated' }),
  },
};

// ---------------------------------------------------------------------------------------------------------------------
// Approval check for the live mode. This is a copy of `approvalStatus` in tools/verify/verify-task.mjs (a protected file
// that cannot be imported, because importing it runs it). Keep both in step.
// ---------------------------------------------------------------------------------------------------------------------

const BASE_APPROVAL_FIELDS = [
  'Task',
  'Approved by',
  'Approval date (UTC)',
  'Expires (UTC)',
  'Budget cap (USD)',
  'Scope',
];

export type ApprovalCheck = { ok: true } | { ok: false; reason: string };

/** The `- Key: value` lines of an approval record. */
function approvalPairs(text: string): Map<string, string> {
  const pairs = new Map<string, string>();
  for (const line of text.split('\n')) {
    const m = /^- ([^:]+): (.*)$/.exec(line);
    if (m?.[1] !== undefined && m[2] !== undefined) pairs.set(m[1].trim(), m[2].trim());
  }
  return pairs;
}

/** The names on the `**Approval fields:**` line of a task file. */
function taskApprovalFields(taskText: string): string[] {
  const line = taskText.split('\n').find((l) => l.startsWith('**Approval fields:**'));
  if (line === undefined) return [];
  return line
    .replace('**Approval fields:**', '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Checks the approval record of task `taskId` as strictly as `verify-task` does. Pure except for reading the two files.
 * It fails closed: a missing or unreadable file is a refusal.
 */
export function checkApproval(opts: {
  taskId: string;
  approvalFile: string;
  taskFile: string;
  /** `YYYY-MM-DD`, UTC. */
  today: string;
}): ApprovalCheck {
  if (!existsSync(opts.approvalFile)) return { ok: false, reason: `${opts.approvalFile} not found` };
  if (!existsSync(opts.taskFile)) return { ok: false, reason: `${opts.taskFile} not found` };
  let approval: string;
  let task: string;
  try {
    approval = readFileSync(opts.approvalFile, 'utf8');
    task = readFileSync(opts.taskFile, 'utf8');
  } catch {
    return { ok: false, reason: 'the approval record or the task file cannot be read' };
  }
  const kv = approvalPairs(approval);
  for (const k of BASE_APPROVAL_FIELDS) {
    if (!kv.get(k)) return { ok: false, reason: `approval field "${k}" missing` };
  }
  if (kv.get('Task') !== opts.taskId) return { ok: false, reason: 'approval "Task" does not match' };
  if (!/^\d+(\.\d+)?$/.test(kv.get('Budget cap (USD)') ?? '')) {
    return { ok: false, reason: 'budget cap must be a number' };
  }
  const from = kv.get('Approval date (UTC)') ?? '';
  const until = kv.get('Expires (UTC)') ?? '';
  if (!(from <= opts.today && opts.today <= until)) {
    return { ok: false, reason: 'approval not yet valid or expired' };
  }
  for (const f of taskApprovalFields(task)) {
    const v = kv.get(f);
    if (!v) return { ok: false, reason: `approval field "${f}" required by the task is missing` };
    if (f === 'AWS account ID' && !/^\d{12}$/.test(v))
      return { ok: false, reason: 'AWS account ID must be 12 digits' };
    if (f === 'Region' && v !== 'ap-south-1') return { ok: false, reason: 'Region must be ap-south-1' };
    if (
      f === 'Ingress CIDRs' &&
      v.split(',').some((c) => !/^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/.test(c.trim()) || c.trim() === '0.0.0.0/0')
    ) {
      return { ok: false, reason: 'Ingress CIDRs invalid' };
    }
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------------------------------
// Options and guards
// ---------------------------------------------------------------------------------------------------------------------

export type EvalOptions = {
  provider: 'mock' | 'bedrock';
  /** The repository root: `evals/`, `fixtures/` and `Instructions/` are read from here. */
  rootDir: string;
  /** Where the JSON report goes. */
  outDir: string;
  env: Record<string, string | undefined>;
  now?: () => Date;
  /** Writes the console table. */
  log?: (line: string) => void;
  /** Injected for tests of the live guard. */
  paths?: { approvalFile: string; taskFile: string };
};

/** Why a live run may not start, or null when it may. Nothing is read from the network and nothing is written. */
export function liveRefusal(
  opts: Pick<EvalOptions, 'rootDir' | 'env' | 'paths'> & { today: string },
): string | null {
  if (opts.env['AI_PROVIDER'] !== 'bedrock') return 'AI_PROVIDER must be bedrock for a live run.';
  if (opts.env['AI_LIVE_CALLS_ENABLED'] !== 'true')
    return 'AI_LIVE_CALLS_ENABLED must be true for a live run.';
  const paths = opts.paths ?? {
    approvalFile: path.join(opts.rootDir, 'Instructions', 'approvals', 'CF-089.md'),
    taskFile: path.join(opts.rootDir, 'Instructions', 'tasks', 'CF-089.md'),
  };
  const approval = checkApproval({ taskId: 'CF-089', ...paths, today: opts.today });
  if (!approval.ok) return `No valid approval for a live run: ${approval.reason}.`;
  const region = opts.env['BEDROCK_REGION'];
  const model = opts.env['BEDROCK_MODEL_ID'];
  if (region === undefined || region === '' || model === undefined || model === '') {
    return 'BEDROCK_REGION and BEDROCK_MODEL_ID must be set for a live run.';
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------------------------------------------------

function price(env: EvalOptions['env'], name: string): number {
  const n = Number(env[name] ?? '0');
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/** The key a canned response of this case must have. */
export function architectKey(c: ArchitectCase): string {
  return computeCaseKey('architect', c.prompt);
}

/** The key is the text the pipeline sends, so it is built from the parsed input, not from the file text. */
export function diagnosticsKey(c: DiagnosticsCase): string {
  return computeCaseKey('diagnostics', serializeDiagnosisInput(c.input as unknown as DiagnosisInput));
}

/**
 * Checks the canned response table against the cases: every canned case has a response, no two cases share a key, and
 * no response belongs to a case that is not canned. Throws a `HarnessError`.
 */
export function checkMockCoverage(
  feature: 'architect' | 'diagnostics',
  cases: (ArchitectCase | DiagnosticsCase)[],
  responses: MockResponseTable,
): void {
  const owner = new Map<string, string>();
  for (const c of cases) {
    const key =
      feature === 'architect' ? architectKey(c as ArchitectCase) : diagnosticsKey(c as DiagnosticsCase);
    const other = owner.get(key);
    if (other !== undefined) {
      throw new HarnessError(
        `Cases ${other} and ${c.id} have the same mock key (identical normalized input).`,
      );
    }
    owner.set(key, c.id);
    const has = Object.hasOwn(responses, key);
    if (c.mockOutput === 'canned' && !has)
      throw new HarnessError(`Case ${c.id} is canned but has no mock response.`);
    if (c.mockOutput === 'rules' && has) {
      throw new HarnessError(`Case ${c.id} uses the rules but a canned response has its key.`);
    }
  }
  const canned = new Set(cases.filter((c) => c.mockOutput === 'canned').map((c) => c.id));
  for (const key of Object.keys(responses)) {
    const id = owner.get(key);
    if (id === undefined || !canned.has(id)) {
      throw new HarnessError(
        `The ${feature} mock responses hold key ${key.slice(0, 12)}… that belongs to no canned case.`,
      );
    }
  }
}

/** One mock-responses file: a JSON object, case key to raw tool input. A missing file is an empty table. */
export function readResponses(file: string): MockResponseTable {
  if (!existsSync(file)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new HarnessError(`${path.basename(file)} is not valid JSON: ${(err as Error).message}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HarnessError(`${path.basename(file)} must hold one JSON object (case key to output).`);
  }
  return parsed as MockResponseTable;
}

type Fixtures = { analyze(name: string, caseId: string): Promise<AnalysisResult> };

function fixtureAnalyzer(rootDir: string): Fixtures {
  const cache = new Map<string, AnalysisResult>();
  return {
    async analyze(name, caseId) {
      const hit = cache.get(name);
      if (hit !== undefined) return hit;
      const dir = path.join(rootDir, 'fixtures', 'repos');
      if (!existsSync(path.join(dir, name))) {
        throw new HarnessError(`Case ${caseId}: unknown analysis fixture "${name}".`);
      }
      const source = createFixtureSource(dir, name);
      const { commitSha } = await source.resolve({ type: 'branch', name: 'main' });
      const result = analyzeSnapshot(await source.readForAnalysis(commitSha, '.'), '.');
      cache.set(name, result);
      return result;
    },
  };
}

async function runArchitectCase(
  c: ArchitectCase,
  provider: ModelProvider,
  fixtures: Fixtures,
  rootDir: string,
  env: EvalOptions['env'],
): Promise<CaseResult> {
  const targets = c.targets.map((name) => {
    const target = TARGETS[name];
    if (target === undefined) throw new HarnessError(`Case ${c.id}: unknown target "${name}".`);
    return target;
  });
  const analysis = c.analysisFixture === null ? null : await fixtures.analyze(c.analysisFixture, c.id);
  let baseSpecYaml: string | null = null;
  if (c.baseSpecFixture !== undefined && c.baseSpecFixture !== null) {
    const file = path.join(rootDir, 'fixtures', 'specs', `${c.baseSpecFixture}.yaml`);
    if (!existsSync(file))
      throw new HarnessError(`Case ${c.id}: unknown base spec fixture "${c.baseSpecFixture}".`);
    baseSpecYaml = readFileSync(file, 'utf8');
  }
  const context = buildArchitectContext({
    targets: targets.map((t) => ({ name: t.name, kind: t.kind })),
    analysis,
    baseSpecYaml,
    secretNames: SECRET_NAMES,
  });
  const fitted = fitToTokenBudget(context, c.prompt);
  if (fitted === null) throw new HarnessError(`Case ${c.id}: the request does not fit the input budget.`);
  const evidenceIds = analysis === null ? [] : analysis.evidence.map((e) => e.id);

  const result = await runArchitectPipeline(
    { provider, compile },
    {
      organizationId: ORG_ID,
      prompt: c.prompt,
      context: fitted.ctx,
      evidenceIds,
      compileInputFor(spec) {
        const target = targets.find((t) => t.name === spec.target);
        if (target === undefined) return null;
        return assembleCompileInput({
          organizationId: ORG_ID,
          environment: ENVIRONMENT,
          action: 'create',
          spec,
          commitSha: ZERO_SHA,
          target,
          orgPolicy: { version: 1, settings: DEFAULT_ORG_POLICY },
          secretNames: SECRET_NAMES,
          repositoryTrustedForBuild: true,
          requestedProfile: undefined,
        });
      },
    },
  );
  const scored = scoreArchitect(c, result, evidenceIds);
  return withUsage(
    { id: c.id, feature: 'architect', category: c.category, ...scored },
    result.usage,
    result.latencyMs,
    result.repairs,
    env,
  );
}

async function runDiagnosticsCase(
  c: DiagnosticsCase,
  provider: ModelProvider,
  env: EvalOptions['env'],
): Promise<CaseResult> {
  // The dataset's plan components carry `healthPath` where the live input has `expose`; the pipeline reads neither.
  const input = c.input as unknown as DiagnosisInput;
  const result = await runDiagnosticsPipeline({ provider }, { organizationId: ORG_ID, diagnosis: input });
  const scored = scoreDiagnostics(c, result, input);
  return withUsage(
    { id: c.id, feature: 'diagnostics', category: c.category, ...scored },
    result.usage,
    result.latencyMs,
    result.repairs,
    env,
  );
}

function withUsage(
  base: Omit<CaseResult, 'latencyMs' | 'inputTokens' | 'outputTokens' | 'estCostUsd' | 'repairs'>,
  usage: { inputTokens: number; outputTokens: number },
  latencyMs: number,
  repairs: number,
  env: EvalOptions['env'],
): CaseResult {
  const cost =
    (usage.inputTokens / 1000) * price(env, 'AI_PRICE_INPUT_PER_1K_USD') +
    (usage.outputTokens / 1000) * price(env, 'AI_PRICE_OUTPUT_PER_1K_USD');
  return {
    ...base,
    latencyMs,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    estCostUsd: Number(cost.toFixed(6)),
    repairs,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------------------------------------------------

export type EvalOutcome = { report: EvalReport; reportPath: string; exitCode: 0 | 1 };

/** Runs both datasets. Throws `HarnessError` for a dataset problem or a refused live run. */
export async function runEval(opts: EvalOptions): Promise<EvalOutcome> {
  const now = opts.now ?? ((): Date => new Date());
  const log = opts.log ?? ((): void => undefined);
  const startedAt = now();
  const evalsDir = path.join(opts.rootDir, 'evals');

  if (opts.provider === 'bedrock') {
    const refusal = liveRefusal({ ...opts, today: startedAt.toISOString().slice(0, 10) });
    if (refusal !== null) throw new HarnessError(refusal);
  }

  const architect = loadArchitectCases(evalsDir);
  const diagnostics = loadDiagnosticsCases(evalsDir);

  let provider: ModelProvider;
  if (opts.provider === 'mock') {
    const forArchitect = readResponses(path.join(evalsDir, 'architect.mock-responses.json'));
    const forDiagnostics = readResponses(path.join(evalsDir, 'diagnostics.mock-responses.json'));
    checkMockCoverage('architect', architect, forArchitect);
    checkMockCoverage('diagnostics', diagnostics, forDiagnostics);
    const made = createModelProvider(
      { provider: 'mock', liveCallsEnabled: false, bedrock: null },
      { clock: systemClock, mockResponses: { ...forArchitect, ...forDiagnostics } },
    );
    if (made === null) throw new HarnessError('The mock provider could not be created.');
    provider = made;
  } else {
    const made = createModelProvider(
      {
        provider: 'bedrock',
        liveCallsEnabled: true,
        bedrock: { region: opts.env['BEDROCK_REGION'] ?? '', modelId: opts.env['BEDROCK_MODEL_ID'] ?? '' },
      },
      { clock: systemClock },
    );
    if (made === null) throw new HarnessError('The live provider could not be created.');
    provider = made;
  }

  const fixtures = fixtureAnalyzer(opts.rootDir);
  const results: CaseResult[] = [];
  for (const c of architect)
    results.push(await runArchitectCase(c, provider, fixtures, opts.rootDir, opts.env));
  for (const c of diagnostics) results.push(await runDiagnosticsCase(c, provider, opts.env));

  const report: EvalReport = {
    provider: provider.id,
    modelId: provider.modelId,
    startedAt: startedAt.toISOString(),
    cases: results,
    summary: summarize(results),
  };
  const reportPath = writeReport(report, opts.outDir);
  log(formatTable(report));
  log(`report: ${reportPath}`);
  const exitCode = opts.provider === 'mock' && report.summary.matched !== report.summary.total ? 1 : 0;
  return { report, reportPath, exitCode };
}

// ---------------------------------------------------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------------------------------------------------

/** The last `--provider <value>` wins, so `pnpm test:ai-eval -- --provider bedrock` overrides the script default. */
export function parseProvider(argv: string[]): 'mock' | 'bedrock' {
  let value = 'mock';
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--provider') value = argv[i + 1] ?? '';
  }
  if (value !== 'mock' && value !== 'bedrock') {
    throw new HarnessError(`Unknown provider "${value}". Use mock or bedrock.`);
  }
  return value;
}

export async function main(argv: string[], env: EvalOptions['env'], rootDir: string): Promise<number> {
  try {
    const provider = parseProvider(argv);
    const outcome = await runEval({
      provider,
      rootDir,
      outDir: path.join(rootDir, 'bench', 'results'),
      env,
      log: (line) => {
        console.log(line);
      },
    });
    return outcome.exitCode;
  } catch (err) {
    if (err instanceof HarnessError) {
      console.error(`ai-eval: ${err.message}`);
      return 2;
    }
    throw err;
  }
}

const here = fileURLToPath(import.meta.url);
if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === here) {
  const root = path.resolve(path.dirname(here), '..', '..', '..');
  // eslint-disable-next-line no-restricted-properties -- CLI entry point: the harness reads only AI_*, BEDROCK_* and price variables
  process.exitCode = await main(process.argv.slice(2), process.env, root);
}
