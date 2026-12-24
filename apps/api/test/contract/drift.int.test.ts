import '@cloudforge/contracts/openapi';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BASELINE_FILE,
  OPENAPI_FILE,
  baselineOf,
  baselineProblems,
  buildDocument,
  checkProblems,
  documentText,
  extendBaseline,
  lint,
  parseFlags,
} from '../../scripts/openapi.js';
import type { Baseline } from '../../scripts/openapi.js';

const doc = buildDocument();
const committed = readFileSync(OPENAPI_FILE, 'utf8');
const baseline = JSON.parse(readFileSync(BASELINE_FILE, 'utf8')) as Baseline;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function copyOfCommitted(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'cf-openapi-'));
  dirs.push(dir);
  const file = path.join(dir, 'openapi.json');
  cpSync(OPENAPI_FILE, file);
  return file;
}
/** A deep copy of the document that a test may change. */
const clone = () => JSON.parse(JSON.stringify(doc)) as typeof doc;

describe('T-API-06: drift between the contracts and the committed file', () => {
  it('T-API-06: the committed document and the baseline are current', () => {
    expect(checkProblems({ committedText: committed, baseline, doc })).toEqual([]);
  });

  it('T-API-06: the baseline lists the 91 operations of the document', () => {
    expect(baseline.operations).toHaveLength(91);
    expect(baselineOf(doc)).toEqual(baseline);
  });

  it('T-API-06: openapi:check fails after a description is edited in a copy of the committed file', () => {
    const edited = committed.replace('"summary": "Get health"', '"summary": "Get health (edited by hand)"');
    expect(edited).not.toBe(committed);
    const problems = checkProblems({ committedText: edited, baseline, doc });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/out of date/);
    // A change in the text that JSON parsing would not see (a space) is drift too: the check is byte equality.
    expect(checkProblems({ committedText: committed.trimEnd(), baseline, doc })).toHaveLength(1);
  });

  it('T-API-06: openapi:check fails when the committed file or the baseline is missing', () => {
    expect(checkProblems({ committedText: null, baseline, doc })[0]).toMatch(/does not exist/);
    expect(checkProblems({ committedText: committed, baseline: null, doc })[0]).toMatch(/does not exist/);
  });
});

describe('T-API-06: the public surface only grows', () => {
  it('T-API-06: removing an operation from the candidate document fails the check', () => {
    const candidate = clone();
    const item = candidate.paths?.['/v1/orgs/{orgId}/members'];
    expect(item).toBeDefined();
    delete (item as Record<string, unknown>)['get'];
    const problems = checkProblems({ committedText: documentText(candidate), baseline, doc: candidate });
    expect(problems).toEqual(['Operation listMembers was removed.']);
  });

  it('T-API-06: changing the path of an operation fails the check', () => {
    const candidate = clone();
    const paths = candidate.paths as Record<string, Record<string, unknown>>;
    const from = paths['/v1/orgs/{orgId}/members'];
    if (from === undefined) throw new Error('members path missing');
    paths['/v1/orgs/{orgId}/people'] = { get: from['get'] };
    delete from['get'];
    expect(baselineProblems(baseline, candidate)).toEqual([
      'Operation listMembers changed from GET /v1/orgs/{orgId}/members to GET /v1/orgs/{orgId}/people.',
    ]);
  });

  it('T-API-06: changing the method of an operation fails the check', () => {
    const candidate = clone();
    const item = candidate.paths?.['/v1/orgs/{orgId}'] as Record<string, unknown>;
    item['put'] = item['patch'];
    delete item['patch'];
    expect(baselineProblems(baseline, candidate)).toEqual([
      'Operation updateOrganization changed from PATCH /v1/orgs/{orgId} to PUT /v1/orgs/{orgId}.',
    ]);
  });

  it('T-API-06: --update-baseline only adds: new operations are appended and old entries are kept as they are', () => {
    const candidate = clone();
    (candidate.paths as Record<string, unknown>)['/v1/orgs/{orgId}/webhook-subscriptions'] = {
      get: { operationId: 'listWebhookSubscriptions' },
    };
    const next = extendBaseline(baseline, candidate);
    expect(next.operations).toHaveLength(92);
    expect(
      next.operations.filter((o) => baseline.operations.some((b) => b.operationId === o.operationId)),
    ).toEqual(baseline.operations);
    expect(next.operations.find((o) => o.operationId === 'listWebhookSubscriptions')).toEqual({
      operationId: 'listWebhookSubscriptions',
      method: 'get',
      path: '/v1/orgs/{orgId}/webhook-subscriptions',
    });
  });

  it('T-API-06: --update-baseline does not hide a removal or a change: the baseline keeps the old entry', () => {
    const candidate = clone();
    const item = candidate.paths?.['/v1/orgs/{orgId}/members'];
    delete (item as Record<string, unknown>)['get'];
    const next = extendBaseline(baseline, candidate);
    expect(next).toEqual(baseline);
    expect(baselineProblems(next, candidate)).toEqual(['Operation listMembers was removed.']);
  });
});

describe('T-API-06: the command line', () => {
  it('T-API-06: pnpm openapi:generate -- --update-baseline passes the flag through the bare double dash', () => {
    expect(parseFlags(['--', '--update-baseline'])).toEqual({ check: false, updateBaseline: true });
    expect(parseFlags(['--update-baseline'])).toEqual({ check: false, updateBaseline: true });
    expect(parseFlags(['--check'])).toEqual({ check: true, updateBaseline: false });
    expect(parseFlags([])).toEqual({ check: false, updateBaseline: false });
  });

  it('T-API-06: an unknown option and the combination of --check with --update-baseline are refused', () => {
    expect(() => parseFlags(['--force'])).toThrow(/Unknown option --force/);
    expect(() => parseFlags(['--check', '--update-baseline'])).toThrow(/cannot be combined/);
  });
});

describe('T-API-06: redocly lint', () => {
  it('T-API-06: the committed document passes lint with the repository configuration', () => {
    const result = lint(OPENAPI_FILE);
    expect(result.output).toContain('valid');
    expect(result.status).toBe(0);
  }, 60_000);

  it('T-API-06: lint fails for a document that has an operation without an operationId', () => {
    const file = copyOfCommitted();
    const broken = clone();
    delete (broken.paths?.['/healthz'] as { get: { operationId?: string } }).get.operationId;
    writeFileSync(file, `${JSON.stringify(broken, null, 2)}\n`);
    const result = lint(file);
    expect(result.status).not.toBe(0);
    expect(result.output).toMatch(/operation-operationId/);
  }, 60_000);

  it('T-API-06: lint fails for an unresolved reference', () => {
    const file = copyOfCommitted();
    const broken = clone();
    const schema = (
      broken.paths?.['/healthz'] as {
        get: { responses: Record<string, { content: Record<string, { schema: unknown }> }> };
      }
    ).get.responses['200']?.content['application/json'];
    if (schema === undefined) throw new Error('healthz response missing');
    schema.schema = { $ref: '#/components/schemas/DoesNotExist' };
    writeFileSync(file, `${JSON.stringify(broken, null, 2)}\n`);
    const result = lint(file);
    expect(result.status).not.toBe(0);
    expect(result.output).toMatch(/no-unresolved-refs/);
  }, 60_000);
});
