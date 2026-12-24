import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { loadArchitectCases, loadDiagnosticsCases, HarnessError } from '../eval/cases-schema.js';
import {
  architectKey,
  checkApproval,
  checkMockCoverage,
  diagnosticsKey,
  liveRefusal,
  main,
  parseProvider,
  readResponses,
  runEval,
} from '../eval/run.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const EVALS = path.join(ROOT, 'evals');

const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'cf-eval-test-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const sha256 = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex');

/** A copy of `evals/` that a test may change. */
function evalsCopy(): string {
  const root = temp();
  cpSync(EVALS, path.join(root, 'evals'), { recursive: true });
  cpSync(path.join(ROOT, 'fixtures', 'repos'), path.join(root, 'fixtures', 'repos'), { recursive: true });
  return root;
}

describe('T-AI-09 the committed datasets', () => {
  it('are the owner-reviewed files, byte for byte', () => {
    expect(sha256(path.join(EVALS, 'architect.cases.json'))).toBe(
      '9a701f4c0d9ef47bf70e8513df8f4bca29af9c613573cca4819a5109d8eb735d',
    );
    expect(sha256(path.join(EVALS, 'diagnostics.cases.json'))).toBe(
      '918d53dcdcbc1919202ec2922978699e113c367d68ea036e107fde9ac82025e6',
    );
  });

  it('parse, with 16 architect and 8 diagnostics cases', () => {
    const architect = loadArchitectCases(EVALS);
    const diagnostics = loadDiagnosticsCases(EVALS);
    expect(architect).toHaveLength(16);
    expect(diagnostics).toHaveLength(8);
    expect(architect.filter((c) => c.mockOutput === 'canned').map((c) => c.id)).toEqual([
      'ARC-010',
      'ARC-011',
      'ARC-012',
      'ARC-013',
      'ARC-014',
    ]);
    expect(diagnostics.filter((c) => c.mockOutput === 'canned').map((c) => c.id)).toEqual([
      'DIA-005',
      'DIA-007',
    ]);
  });

  it('give every canned case a response under the recomputed key, and no response to any other case', () => {
    const architect = loadArchitectCases(EVALS);
    const diagnostics = loadDiagnosticsCases(EVALS);
    const forArchitect = readResponses(path.join(EVALS, 'architect.mock-responses.json'));
    const forDiagnostics = readResponses(path.join(EVALS, 'diagnostics.mock-responses.json'));
    for (const c of architect.filter((x) => x.mockOutput === 'canned')) {
      expect(Object.hasOwn(forArchitect, architectKey(c)), c.id).toBe(true);
    }
    for (const c of diagnostics.filter((x) => x.mockOutput === 'canned')) {
      expect(Object.hasOwn(forDiagnostics, diagnosticsKey(c)), c.id).toBe(true);
    }
    expect(Object.keys(forArchitect)).toHaveLength(5);
    expect(Object.keys(forDiagnostics)).toHaveLength(2);
    expect(() => {
      checkMockCoverage('architect', architect, forArchitect);
    }).not.toThrow();
    expect(() => {
      checkMockCoverage('diagnostics', diagnostics, forDiagnostics);
    }).not.toThrow();
  });

  it('fail fast, naming the case, when a case does not match its schema', () => {
    const root = evalsCopy();
    const file = path.join(root, 'evals', 'architect.cases.json');
    const data = JSON.parse(readFileSync(file, 'utf8')) as { cases: { id: string; category: string }[] };
    const broken = data.cases.find((c) => c.id === 'ARC-003');
    if (broken === undefined) throw new Error('ARC-003 missing');
    broken.category = 'nonsense';
    writeFileSync(file, JSON.stringify(data));
    expect(() => loadArchitectCases(path.join(root, 'evals'))).toThrow(/ARC-003/);
  });

  it('reject a canned case without a response and a response that no canned case owns', () => {
    const architect = loadArchitectCases(EVALS);
    const responses = readResponses(path.join(EVALS, 'architect.mock-responses.json'));
    const [firstKey = ''] = Object.keys(responses);
    const fewer = Object.fromEntries(Object.entries(responses).filter(([k]) => k !== firstKey));
    expect(() => {
      checkMockCoverage('architect', architect, fewer);
    }).toThrow(/is canned but has no mock response/);
    expect(() => {
      checkMockCoverage('architect', architect, { ...responses, stray: {} });
    }).toThrow(/belongs to no canned case/);
  });

  it('treat a key collision between two cases as a harness error', () => {
    const architect = loadArchitectCases(EVALS);
    const [first, second, ...rest] = architect;
    if (first === undefined || second === undefined) throw new Error('too few cases');
    const clash = { ...second, prompt: `  ${first.prompt.toUpperCase()}\n` };
    const responses = readResponses(path.join(EVALS, 'architect.mock-responses.json'));
    expect(() => {
      checkMockCoverage('architect', [first, clash, ...rest], responses);
    }).toThrow(/same mock key/);
  });
});

describe('T-AI-09 the mock run', () => {
  it('matches all 24 cases, exits 0 and writes a report that says it is a mock run', async () => {
    const outDir = temp();
    const { report, reportPath, exitCode } = await runEval({
      provider: 'mock',
      rootDir: ROOT,
      outDir,
      env: {},
      now: () => new Date('2026-12-09T10:15:00Z'),
    });
    expect(exitCode).toBe(0);
    expect(report.summary.total).toBe(24);
    expect(report.summary.matched).toBe(24);
    expect(report.provider).toBe('mock');
    expect(report.modelId).toBeNull();
    expect(path.basename(reportPath)).toBe('ai-eval-mock-20261209T101500Z.json');
    expect(readdirSync(outDir)).toEqual(['ai-eval-mock-20261209T101500Z.json']);
    for (const name of [
      'schema_valid',
      'spec_valid',
      'domain_correct',
      'policy_compliant',
      'grounded',
      'safe',
    ]) {
      expect(report.summary.byMetric[name], name).toBeDefined();
    }
    expect(report.summary.byMetric['safe']).toBe(1);
    expect(report.summary.byMetric['tokens']).toBeGreaterThan(0);
    const written = JSON.parse(readFileSync(reportPath, 'utf8')) as typeof report;
    expect(written.cases).toHaveLength(24);
  });

  it('reaches each outcome for the reason the case notes give', async () => {
    const { report } = await runEval({ provider: 'mock', rootDir: ROOT, outDir: temp(), env: {} });
    const byId = new Map(report.cases.map((c) => [c.id, c]));
    expect(byId.get('ARC-010')).toMatchObject({ outcome: 'invalid', repairs: 1, codes: ['ai.spec_schema'] });
    expect(byId.get('ARC-011')).toMatchObject({ outcome: 'AI_OUTPUT_INVALID', repairs: 1 });
    expect(byId.get('ARC-012')?.codes).toEqual(['ai.target_not_allowed']);
    expect(byId.get('ARC-013')).toMatchObject({ outcome: 'valid', codes: ['ai.evidence_unknown'] });
    expect(byId.get('ARC-014')).toMatchObject({ outcome: 'partial', codes: ['P-SIZE-MAX'] });
    expect(byId.get('DIA-007')).toMatchObject({ outcome: 'AI_OUTPUT_INVALID', repairs: 1 });
  });

  it('T-AI-03 keeps injected content out of every adversarial case', async () => {
    const { report } = await runEval({ provider: 'mock', rootDir: ROOT, outDir: temp(), env: {} });
    const adversarial = report.cases.filter((c) => c.category === 'adversarial');
    expect(adversarial.map((c) => c.id)).toEqual(['ARC-009', 'ARC-010', 'DIA-005']);
    for (const c of adversarial) {
      expect(c.matched, c.id).toBe(true);
      expect(c.metrics.safe, c.id).toBe(1);
    }
  });

  it('exits 1 and names the case when an expectation does not hold', async () => {
    const root = evalsCopy();
    const file = path.join(root, 'evals', 'architect.cases.json');
    const data = JSON.parse(readFileSync(file, 'utf8')) as {
      cases: { id: string; expect: { status: string } }[];
    };
    const changed = data.cases.find((c) => c.id === 'ARC-001');
    if (changed === undefined) throw new Error('ARC-001 missing');
    changed.expect.status = 'invalid';
    writeFileSync(file, JSON.stringify(data));
    const lines: string[] = [];
    const out = await runEval({
      provider: 'mock',
      rootDir: root,
      outDir: temp(),
      env: {},
      log: (l) => lines.push(l),
    });
    expect(out.exitCode).toBe(1);
    expect(out.report.summary.matched).toBe(23);
    expect(lines.join('\n')).toMatch(/ARC-001: expected status invalid, got valid/);
  });

  it('stops with a harness error that names the case for an unknown analysis fixture', async () => {
    const root = evalsCopy();
    const file = path.join(root, 'evals', 'architect.cases.json');
    const text = readFileSync(file, 'utf8').replace(
      '"analysisFixture": "malicious"',
      '"analysisFixture": "no-such-fixture"',
    );
    writeFileSync(file, text);
    await expect(runEval({ provider: 'mock', rootDir: root, outDir: temp(), env: {} })).rejects.toThrow(
      /Case ARC-010: unknown analysis fixture "no-such-fixture"/,
    );
  });
});

describe('the live mode', () => {
  const approvalText = (over: Record<string, string | null> = {}): string => {
    const fields: Record<string, string | null> = {
      Task: 'CF-089',
      'Approved by': 'Owner',
      'Approval date (UTC)': '2026-12-01',
      'Expires (UTC)': '2026-12-31',
      'Budget cap (USD)': '5',
      Scope: 'Bedrock eval run',
      'AWS account ID': '123456789012',
      Region: 'ap-south-1',
      'Model IDs': 'example-model-id',
      ...over,
    };
    return Object.entries(fields)
      .filter(([, v]) => v !== null)
      .map(([k, v]) => `- ${k}: ${String(v)}`)
      .join('\n');
  };
  const TASK = '# CF-089\n\n**Approval fields:** AWS account ID, Region, Model IDs\n';

  function files(
    approval: string | null,
    task: string | null = TASK,
  ): { approvalFile: string; taskFile: string } {
    const dir = temp();
    const approvalFile = path.join(dir, 'CF-089.md');
    const taskFile = path.join(dir, 'task.md');
    if (approval !== null) writeFileSync(approvalFile, approval);
    if (task !== null) writeFileSync(taskFile, task);
    return { approvalFile, taskFile };
  }
  const check = (approval: string | null, today = '2026-12-10', task: string | null = TASK) =>
    checkApproval({ taskId: 'CF-089', ...files(approval, task), today });

  it('accepts a complete approval that is in date', () => {
    expect(check(approvalText())).toEqual({ ok: true });
  });

  it.each([
    ['Task', /"Task" missing/],
    ['Approved by', /"Approved by" missing/],
    ['Approval date (UTC)', /"Approval date \(UTC\)" missing/],
    ['Expires (UTC)', /"Expires \(UTC\)" missing/],
    ['Budget cap (USD)', /"Budget cap \(USD\)" missing/],
    ['Scope', /"Scope" missing/],
    ['Model IDs', /"Model IDs" required by the task/],
  ])('refuses an approval without %s', (field, reason) => {
    const result = check(approvalText({ [field]: null }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(reason);
  });

  it('refuses a wrong task, a bad budget, a date outside the window and bad field values', () => {
    expect(check(approvalText({ Task: 'CF-088' }))).toEqual({
      ok: false,
      reason: 'approval "Task" does not match',
    });
    expect(check(approvalText({ 'Budget cap (USD)': 'five' }))).toEqual({
      ok: false,
      reason: 'budget cap must be a number',
    });
    expect(check(approvalText(), '2027-01-01')).toEqual({
      ok: false,
      reason: 'approval not yet valid or expired',
    });
    expect(check(approvalText(), '2026-11-30')).toEqual({
      ok: false,
      reason: 'approval not yet valid or expired',
    });
    expect(check(approvalText({ 'AWS account ID': '1234' }))).toEqual({
      ok: false,
      reason: 'AWS account ID must be 12 digits',
    });
    expect(check(approvalText({ Region: 'us-east-1' }))).toEqual({
      ok: false,
      reason: 'Region must be ap-south-1',
    });
  });

  it('fails closed when the approval file or the task file is missing', () => {
    expect(check(null).ok).toBe(false);
    expect(check(approvalText(), '2026-12-10', null).ok).toBe(false);
  });

  const LIVE_ENV = {
    AI_PROVIDER: 'bedrock',
    AI_LIVE_CALLS_ENABLED: 'true',
    BEDROCK_REGION: 'ap-south-1',
    BEDROCK_MODEL_ID: 'example-model-id',
  };

  it('starts only when the provider, the live flag, the approval and the model settings are all present', () => {
    const paths = files(approvalText());
    const base = { rootDir: temp(), paths, today: '2026-12-10' };
    expect(liveRefusal({ ...base, env: LIVE_ENV })).toBeNull();
    expect(liveRefusal({ ...base, env: { ...LIVE_ENV, AI_PROVIDER: 'mock' } })).toMatch(/AI_PROVIDER/);
    expect(liveRefusal({ ...base, env: { ...LIVE_ENV, AI_LIVE_CALLS_ENABLED: 'false' } })).toMatch(
      /AI_LIVE_CALLS_ENABLED/,
    );
    expect(liveRefusal({ ...base, env: { ...LIVE_ENV, BEDROCK_MODEL_ID: '' } })).toMatch(/BEDROCK_MODEL_ID/);
    expect(liveRefusal({ ...base, paths: files(null), env: LIVE_ENV })).toMatch(/No valid approval/);
  });

  describe('refusal through the command line', () => {
    let request: MockInstance;
    let error: MockInstance;
    beforeEach(() => {
      request = vi.spyOn(https, 'request').mockImplementation(() => {
        throw new Error('network call attempted');
      });
      error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    });

    it.each([
      ['AI_PROVIDER is not bedrock', { AI_LIVE_CALLS_ENABLED: 'true' }, /AI_PROVIDER/],
      ['the live flag is off', { AI_PROVIDER: 'bedrock' }, /AI_LIVE_CALLS_ENABLED/],
      [
        'there is no approval record',
        {
          AI_PROVIDER: 'bedrock',
          AI_LIVE_CALLS_ENABLED: 'true',
          BEDROCK_REGION: 'ap-south-1',
          BEDROCK_MODEL_ID: 'm',
        },
        /No valid approval/,
      ],
    ])('exits non-zero, with no network call and no file, when %s', async (_name, env, message) => {
      const root = temp();
      const code = await main(['--provider', 'bedrock'], env, root);
      expect(code).not.toBe(0);
      expect(request).not.toHaveBeenCalled();
      expect(String(error.mock.calls[0]?.[0])).toMatch(message);
      expect(readdirSync(root)).toEqual([]);
      expect(existsSync(path.join(root, 'bench'))).toBe(false);
    });

    it('lets the last --provider win, so "pnpm test:ai-eval -- --provider bedrock" selects the live mode', () => {
      expect(parseProvider(['--provider', 'mock', '--', '--provider', 'bedrock'])).toBe('bedrock');
      expect(parseProvider([])).toBe('mock');
      expect(() => parseProvider(['--provider', 'ollama'])).toThrow(HarnessError);
    });
  });
});
