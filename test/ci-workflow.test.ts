import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ci = readFileSync(path.resolve(import.meta.dirname, '../.github/workflows/ci.yml'), 'utf8');

/** Text of one job (everything between its `  name:` line and the next job). */
function job(name: string): string {
  const match = new RegExp(`^  ${name}:\\n((?:(?:    .*)?\\n)*)`, 'm').exec(ci);
  expect(match, `job "${name}" should exist`).not.toBeNull();
  return match?.[1] ?? '';
}

/** Splits a job into its steps (each starts with `      - `). */
const stepsOf = (jobText: string): string[] => jobText.split(/^ {6}- /m).slice(1);

const HASH_FILES_CONDITION = "if: hashFiles('Instructions/tools/docs-check/check-docs.mjs') != ''";

describe('ci.yml', () => {
  it('runs on pull requests and pushes to main (and dev)', () => {
    expect(ci).toMatch(/^on:\n {2}pull_request:\n {2}push:\n {4}branches: \[main(, dev)?\]$/m);
  });

  it('grants read-only repository permissions at the top level', () => {
    expect(ci).toContain('\npermissions:\n  contents: read\n');
  });

  it('never uses pull_request_target or secrets', () => {
    expect(ci).not.toContain('pull_request_target');
    expect(ci).not.toContain('secrets.');
  });

  it('pins every action to a full commit SHA with a version comment', () => {
    const uses = ci.split('\n').filter((line) => /\buses:/.test(line));
    expect(uses.length).toBeGreaterThan(0);
    for (const line of uses) expect(line).toMatch(/uses: [\w.-]+\/[\w.-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
  });

  it('defines the docs, static and unit jobs', () => {
    for (const name of ['docs', 'static', 'unit']) expect(job(name)).not.toBe('');
  });

  it('uses the pinned runner and a timeout in every job', () => {
    for (const name of ['docs', 'static', 'unit']) {
      expect(job(name)).toContain('runs-on: ubuntu-24.04');
      expect(job(name)).toContain('timeout-minutes: 15');
    }
  });
});

describe('docs job', () => {
  const docs = job('docs');

  it('runs both pack checks from the repository root', () => {
    expect(docs).toContain('run: node Instructions/tools/docs-check/check-docs.mjs');
    expect(docs).toContain('run: node Instructions/tools/verify/check-deps.mjs');
  });

  it('has no job-level condition (hashFiles is only valid on steps)', () => {
    expect(docs).not.toMatch(/^ {4}if:/m);
  });

  it('puts the hashFiles condition on every step except checkout', () => {
    const steps = stepsOf(docs);
    expect(steps.length).toBe(4);
    for (const step of steps) {
      if (step.includes('actions/checkout@')) {
        expect(step).not.toContain('hashFiles');
      } else {
        expect(step).toContain(HASH_FILES_CONDITION);
      }
    }
  });

  it('explains why it is skipped on GitHub', () => {
    expect(ci).toContain(
      '# Skipped on GitHub because the Instructions/ pack is git-ignored; runs only where it exists.\n  # The condition is on the steps',
    );
    expect(ci.indexOf('# Skipped on GitHub')).toBeLessThan(ci.indexOf('\n  docs:\n'));
  });
});

describe('static and unit jobs', () => {
  it('static installs with a frozen lockfile and runs format, lint and typecheck', () => {
    const text = job('static');
    for (const command of [
      'pnpm install --frozen-lockfile',
      'pnpm format:check',
      'pnpm lint',
      'pnpm typecheck',
    ]) {
      expect(text).toContain(`- run: ${command}\n`);
    }
    expect(text).toContain('node-version-file: .nvmrc');
    expect(text).toContain('cache: pnpm');
  });

  it('unit waits for static and runs the unit tests', () => {
    const text = job('unit');
    expect(text).toContain('needs: static');
    expect(text).toContain('- run: pnpm test:unit\n');
  });
});
