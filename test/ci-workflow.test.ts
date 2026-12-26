import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// These tests read repository files only. CI does not have the git-ignored Instructions/ pack.
const root = path.resolve(import.meta.dirname, '..');
const read = (file: string): string => readFileSync(path.join(root, file), 'utf8');
const ci = read('.github/workflows/ci.yml');
const gitleaks = read('.gitleaks.toml');
const dependabot = read('.github/dependabot.yml');
const images = JSON.parse(read('infra/local/images.json')) as Record<string, string>;

/** Text of one job (everything between its `  name:` line and the next job). */
function job(name: string): string {
  const match = new RegExp(`^  ${name}:\\n((?:(?:    .*)?\\n)*)`, 'm').exec(ci);
  expect(match, `job "${name}" should exist`).not.toBeNull();
  return match?.[1] ?? '';
}

/** Splits a job into its steps (each starts with `      - `). */
const stepsOf = (jobText: string): string[] => jobText.split(/^ {6}- /m).slice(1);

const HASH_FILES_CONDITION = "if: hashFiles('Instructions/tools/docs-check/check-docs.mjs') != ''";
const JOBS = [
  'docs',
  'static',
  'unit',
  'integration',
  'e2e',
  'terraform',
  'images',
  'security',
  'ai-eval',
  'openapi',
] as const;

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
    expect(ci).not.toContain('secrets[');
  });

  it('pins every action to a full commit SHA with a version comment', () => {
    const uses = ci.split('\n').filter((line) => /\buses:/.test(line));
    expect(uses.length).toBeGreaterThan(0);
    for (const line of uses) expect(line).toMatch(/uses: [\w.-]+\/[\w.-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
  });

  it('defines all ten jobs of CI_CD section 2 and no others', () => {
    const jobsSection = ci.slice(ci.indexOf('\njobs:\n'));
    const names = [...jobsSection.matchAll(/^ {2}([a-z0-9-]+):$/gm)].map((match) => match[1]);
    expect(names).toEqual([...JOBS]);
  });

  it('gives every job a pinned runner and the timeout of CI_CD section 5', () => {
    const timeouts: Record<(typeof JOBS)[number], number> = {
      docs: 10,
      static: 15,
      unit: 15,
      integration: 30,
      e2e: 30,
      terraform: 15,
      images: 30,
      security: 10,
      'ai-eval': 10,
      openapi: 10,
    };
    for (const name of JOBS) {
      expect(job(name), name).toContain('runs-on: ubuntu-24.04');
      expect(job(name), name).toContain(`timeout-minutes: ${String(timeouts[name])}\n`);
    }
  });

  it('orders the jobs with the needs of CI_CD section 2', () => {
    for (const name of ['unit', 'integration', 'e2e', 'images', 'ai-eval', 'openapi']) {
      expect(job(name), name).toContain('    needs: static\n');
    }
    for (const name of ['docs', 'static', 'terraform', 'security']) {
      expect(job(name), name).not.toMatch(/^ {4}needs:/m);
    }
  });

  it('gives no job its own permissions, so none can write or escalate', () => {
    expect(ci).not.toMatch(/^ {4}permissions:/m);
    expect(ci).not.toMatch(/write/);
    expect(ci).not.toMatch(/id-token/);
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

  it('unit waits for static, runs the unit tests with coverage and uploads the coverage for 7 days', () => {
    const text = job('unit');
    expect(text).toContain('needs: static');
    expect(text).toContain('- run: pnpm test:unit --coverage\n');
    expect(text).toContain('name: unit-coverage');
    expect(text).toContain('path: coverage/');
    expect(text).toContain('retention-days: 7');
  });
});

describe('integration job', () => {
  const integration = job('integration');

  it('runs Postgres as a service with the digest from infra/local/images.json', () => {
    expect(integration).toContain(`image: ${images['postgres'] ?? 'missing'}\n`);
    expect(integration).toContain('POSTGRES_DB: cloudforge');
  });

  it('starts ElasticMQ with docker run, the digest from images.json and the repository config mounted read-only', () => {
    expect(integration).toContain(
      `softwaremill/elasticmq-native:1.7.1@sha256:${(images['elasticmq'] ?? '').split('@sha256:')[1] ?? 'missing'}`,
    );
    expect(integration).toContain(
      '-v "${{ github.workspace }}/infra/local/elasticmq.conf:/opt/elasticmq.conf:ro"',
    );
  });

  it('waits for ElasticMQ for at most 30 seconds', () => {
    expect(integration).toContain('for i in $(seq 1 30); do');
    expect(integration).toContain('http://localhost:9324/?Action=ListQueues');
  });

  it('migrates the database before the integration tests, with the local service URLs', () => {
    expect(integration.indexOf('- run: pnpm db:migrate')).toBeLessThan(
      integration.indexOf('- run: pnpm test:integration'),
    );
    expect(integration).toContain(
      'DATABASE_URL: postgresql://cloudforge:cloudforge@localhost:5432/cloudforge',
    );
    expect(integration).toContain('QUEUE_ENDPOINT: http://localhost:9324');
  });

  it('uses only public development values in its environment', () => {
    expect(integration).not.toContain('SECRET');
    expect(integration).not.toContain('PEPPER');
    expect(integration).not.toContain('secrets.');
  });
});

describe('e2e job', () => {
  const e2e = job('e2e');

  it('runs without service containers, because scripts/e2e.mjs starts its own infrastructure', () => {
    expect(e2e).not.toMatch(/^ {4}services:/m);
    expect(ci).toContain('scripts/e2e.mjs starts its own Postgres and ElasticMQ through compose');
  });

  it('runs the Playwright journeys and uploads the report on failure for 7 days', () => {
    expect(e2e).toContain('- run: pnpm test:e2e\n');
    expect(e2e).toContain('if: failure()');
    expect(e2e).toContain('name: playwright-report');
    expect(e2e).toContain('path: e2e/.results/');
    expect(e2e).toContain('retention-days: 7');
  });

  it('installs chromium and copies .env.example to .env before the e2e command', () => {
    expect(e2e).toContain('- run: pnpm exec playwright install --with-deps chromium\n');
    expect(e2e).toContain('- run: cp .env.example .env\n');
    expect(e2e.indexOf('- run: cp .env.example .env')).toBeLessThan(e2e.indexOf('- run: pnpm test:e2e'));
  });

  it('generates the Prisma client after the install and before the e2e command', () => {
    const generate = e2e.indexOf('- run: pnpm db:generate\n');
    expect(generate, 'e2e runs db:generate').toBeGreaterThan(-1);
    expect(generate).toBeGreaterThan(e2e.indexOf('- run: pnpm install --frozen-lockfile\n'));
    expect(generate).toBeLessThan(e2e.indexOf('- run: pnpm test:e2e\n'));
  });
});

describe('terraform, images, ai-eval and openapi jobs', () => {
  it('check Terraform with the pinned 1.16.7 binary and no wrapper', () => {
    const text = job('terraform');
    expect(text).toContain('terraform_version: 1.16.7');
    expect(text).toContain('terraform_wrapper: false');
    expect(text).toContain('- run: pnpm tf:check\n');
  });

  it('build the images without pushing them', () => {
    const text = job('images');
    expect(text).toContain('- run: pnpm images:build\n');
    expect(ci).not.toMatch(/docker (push|login)/);
    expect(ci).not.toMatch(/push: true/);
  });

  it('run the AI evaluation and the OpenAPI check', () => {
    expect(job('ai-eval')).toContain('- run: pnpm test:ai-eval\n');
    expect(job('openapi')).toContain('- run: pnpm openapi:check\n');
  });

  it('generate the Prisma client before the AI evaluation, which imports it through the database package', () => {
    const text = job('ai-eval');
    const generate = text.indexOf('- run: pnpm db:generate\n');
    expect(generate, 'ai-eval runs db:generate').toBeGreaterThan(-1);
    expect(generate).toBeLessThan(text.indexOf('- run: pnpm test:ai-eval\n'));
  });
});

describe('security job', () => {
  const security = job('security');

  it('checks out full history so gitleaks can scan every commit', () => {
    expect(security).toContain('fetch-depth: 0');
  });

  it('downloads the pinned gitleaks release and verifies its SHA256 before running it', () => {
    expect(security).toContain('GITLEAKS_VERSION: 8.30.1');
    expect(security).toMatch(/GITLEAKS_SHA256_LINUX_X64: [0-9a-f]{64}\n/);
    expect(security).toContain('sha256sum -c -');
    expect(security).toContain('gitleaks git --config .gitleaks.toml --redact --no-banner --exit-code 1 .');
  });

  it('audits production dependencies at high severity', () => {
    expect(security).toContain('- run: pnpm audit --prod --audit-level=high\n');
  });

  it('pins the gitleaks digest to the release checksums (CF-080 record: 8.30.1 linux x64)', () => {
    expect(security).toContain('551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb');
  });
});

describe('.gitleaks.toml', () => {
  const allowlists = gitleaks.split('[[allowlists]]').slice(1);

  it('keeps the default rules and has no global allowlist or rule override', () => {
    expect(gitleaks).toContain('[extend]\nuseDefault = true');
    expect(gitleaks).not.toMatch(/^\[allowlist\]/m);
    expect(gitleaks).not.toMatch(/^\[\[rules\]\]/m);
  });

  it('has at least one narrow allowlist entry', () => {
    expect(allowlists.length).toBeGreaterThan(0);
  });

  it('gives every allowlist a description, one path and the rule ids it may suppress, never a global rule', () => {
    for (const entry of allowlists) {
      expect(entry, entry.slice(0, 80)).toMatch(/^description = ".+"$/m);
      expect(entry, entry.slice(0, 80)).toMatch(/^paths = \['''\^[^\n']+\$'''\]$/m);
      expect(entry, entry.slice(0, 80)).toMatch(/^targetRules = \["[a-z-]+"(, "[a-z-]+")*\]$/m);
      expect(entry, entry.slice(0, 80)).not.toMatch(/^regexes =/m);
    }
  });

  it('names a file that exists in the repository, and the description says which file', () => {
    for (const entry of allowlists) {
      const pattern = /^paths = \['''\^(.+)\$'''\]$/m.exec(entry)?.[1] ?? '';
      const file = pattern.replace(/\\\./g, '.');
      expect(existsSync(path.join(root, file)), `${file} exists`).toBe(true);
      const description = /^description = "(.+)"$/m.exec(entry)?.[1] ?? '';
      expect(description.startsWith(`${file}:`) || description.includes(file), file).toBe(true);
    }
  });
});

describe('.github/dependabot.yml', () => {
  it('updates npm and GitHub Actions weekly, in pull requests only', () => {
    expect(dependabot).toContain('version: 2');
    expect(dependabot).toContain('package-ecosystem: npm');
    expect(dependabot).toContain('package-ecosystem: github-actions');
    expect(dependabot.match(/interval: weekly/g)).toHaveLength(2);
  });

  it('groups minor and patch updates and ignores major updates (CI_CD section 6)', () => {
    expect(dependabot).toContain("update-types: ['minor', 'patch']");
    expect(dependabot).toContain("'version-update:semver-major'");
  });
});
