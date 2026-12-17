import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import type { AnalysisResult } from '@cloudforge/contracts';
import { normalizeSpec, parseSpecYaml, specToYaml } from '@cloudforge/spec';
import { analyzeSnapshot, applyOverrides, draftSpecFromAnalysis } from '../../src/index.js';
import { isSecretLike } from '../../src/analysis/secrets.js';
import { FIXTURE_NAMES, analyzeFixture, expectedDir, inputOf, repoRoot } from './helpers/fixtures.js';
import { assertProperty, deepFreeze, overridesDoc } from './helpers/arbitraries.js';

const results = Object.fromEntries(
  await Promise.all(FIXTURE_NAMES.map(async (n) => [n, await analyzeFixture(n)] as const)),
) as Record<(typeof FIXTURE_NAMES)[number], AnalysisResult>;

type DraftOptions = { name: string; target: string; ttlHours?: number };
const opts: DraftOptions = { name: 'notes-preview', target: 'local' };
const draft = (r: AnalysisResult, o: DraftOptions = opts) => draftSpecFromAnalysis(r, o);
const okDraft = (r: AnalysisResult, o = opts) => {
  const d = draft(r, o);
  if (!d.ok) throw new Error(JSON.stringify(d.issues));
  return d;
};
const yamlOf = (r: AnalysisResult) => specToYaml(okDraft(r).spec);

describe('draftSpecFromAnalysis: demo-notes', () => {
  it('T-REPO-09: the demo-notes draft equals the committed golden fixtures/expected/demo-notes.draft.yaml', async () => {
    const golden = await readFile(path.join(expectedDir, 'demo-notes.draft.yaml'), 'utf8');
    expect(yamlOf(results['demo-notes'])).toBe(golden);
    expect(parseSpecYaml(golden).ok).toBe(true);
  });

  it('T-REPO-09: the draft matches fixtures/specs/notes-local.yaml apart from the documented differences', async () => {
    const hand = await readFile(path.join(repoRoot, 'fixtures', 'specs', 'notes-local.yaml'), 'utf8');
    const handParsed = parseSpecYaml(hand);
    if (!handParsed.ok) throw new Error('notes-local.yaml is invalid');
    const expected = normalizeSpec(handParsed.spec);
    const actual = normalizeSpec(okDraft(results['demo-notes']).spec);

    // Differences a draft cannot avoid, each checked here and then removed before the comparison:
    // 1. ttl: notes-local sets 4 hours, the draft uses the default 24 (no ttlHours option given).
    expect(expected.ttlHours).toBe(4);
    expect(actual.ttlHours).toBe(24);
    // 2. seed: the analysis result has no seed information (REPO_INTELLIGENCE section 9), so the draft has no seed.sqlFile.
    expect(expected.components.find((c) => c.name === 'db')?.postgres?.seedSqlFile).toBe('db/seed.sql');
    expect(actual.components.find((c) => c.name === 'db')?.postgres?.seedSqlFile).toBeNull();
    // 3. order: the draft lists components sorted by name; notes-local lists web, api, db.
    expect(actual.components.map((c) => c.name)).toEqual(['api', 'db', 'web']);

    const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : 1);
    const comparable = {
      ...expected,
      ttlHours: 24,
      components: expected.components
        .map((c) => (c.postgres ? { ...c, postgres: { ...c.postgres, seedSqlFile: null } } : c))
        .sort(byName),
    };
    expect({ ...actual, components: [...actual.components].sort(byName) }).toEqual(comparable);
  });

  it('T-REPO-09: uses the ttlHours option and the documented defaults', () => {
    const spec = okDraft(results['demo-notes'], { ...opts, ttlHours: 4 }).spec;
    expect(spec.spec).toMatchObject({ target: 'local', ttl: { hours: 4 }, planningProfile: 'minimal-cost' });
    const db = spec.spec.components.find((c) => c.name === 'db');
    expect(db).toMatchObject({
      type: 'postgres',
      postgres: { version: '17', database: 'notes', user: 'notes' },
    });
    expect(JSON.stringify(spec)).not.toContain('seed');
    for (const c of spec.spec.components) expect(c).not.toHaveProperty('size');
  });
});

describe('draftSpecFromAnalysis: other fixtures', () => {
  it('T-REPO-09: compose-basic gives a valid draft with health paths only when detected with medium or high confidence', () => {
    const d = okDraft(results['compose-basic']);
    const web = d.spec.spec.components.find((c) => c.name === 'web');
    const api = d.spec.spec.components.find((c) => c.name === 'api');
    expect(web).not.toHaveProperty('healthCheck'); // default "/" has confidence low
    expect(api).toMatchObject({ healthCheck: { path: '/healthz' }, dependsOn: ['db'] });
    expect(d.notes).toEqual([]);
  });

  it('T-REPO-09: omits interpolated and unset env entries and lists each of them in notes', () => {
    const r = analyzeSnapshot(
      inputOf({
        'compose.yaml':
          'services:\n  app:\n    build: .\n    ports: ["8080"]\n    environment:\n      URL: ${BASE}/x\n      LEVEL: info\n',
      }),
      '.',
    );
    const withList = analyzeSnapshot(
      inputOf({
        'compose.yaml':
          'services:\n  app:\n    build: .\n    ports: ["8080"]\n    environment: ["A=1", "B"]\n',
      }),
      '.',
    );
    const d = okDraft(r);
    expect(d.spec.spec.components[0]).toMatchObject({ env: { LEVEL: { value: 'info' } } });
    expect(JSON.stringify(d.spec)).not.toContain('URL');
    expect(d.notes).toEqual([expect.stringContaining('Set URL on "app"')]);
    const l = okDraft(withList);
    expect(l.notes).toEqual([expect.stringContaining('Set B on "app"')]);
    expect(l.spec.spec.components[0]).toMatchObject({ env: { A: { value: '1' } } });
  });

  it('T-REPO-09: node-single draft has the right build, port and no health check', () => {
    const c = okDraft(results['node-single']).spec.spec.components[0];
    expect(c).toMatchObject({
      name: 'acme-hello-svc',
      port: 8081,
      expose: 'public',
      build: { context: '.' },
    });
    expect(c).not.toHaveProperty('healthCheck');
  });

  it.each(['unsupported-python', 'ambiguous-manifest', 'too-many-services'] as const)(
    'T-REPO-09: %s gives draft.no_components',
    (name) => {
      const d = draft(results[name]);
      expect(d).toMatchObject({ ok: false, issues: [{ code: 'draft.no_components' }] });
    },
  );

  it('T-REPO-07: the cycle in cycle-manifest gives draft.cycle with the path', () => {
    const d = draft(results['cycle-manifest']);
    expect(d).toMatchObject({
      ok: false,
      issues: [{ code: 'draft.cycle', severity: 'error', meta: { cycle: 'a,b,a' } }],
    });
  });

  it('T-REPO-09: excluding every component gives draft.no_components', () => {
    const r = applyOverrides(results['demo-notes'], {
      components: { api: { exclude: true }, db: { exclude: true }, web: { exclude: true } },
      edges: { add: [], remove: [] },
    });
    expect(draft(r)).toMatchObject({ ok: false, issues: [{ code: 'draft.no_components' }] });
  });

  it('T-REPO-09: a container service without a port gives draft.missing_port at /components/<name>', () => {
    const r = analyzeSnapshot(
      inputOf({
        'compose.yaml': 'services:\n  app:\n    build: .\n  other:\n    build: ./o\n    ports: ["3000"]\n',
      }),
      '.',
    );
    expect(draft(r)).toMatchObject({
      ok: false,
      issues: [{ code: 'draft.missing_port', path: '/components/app' }],
    });
    const fixed = applyOverrides(r, { components: { app: { port: 8080 } }, edges: { add: [], remove: [] } });
    expect(draft(fixed).ok).toBe(true);
  });

  it('T-REPO-09: returns the parser issues instead of throwing when the draft is not a valid spec (port 80)', () => {
    const r = analyzeSnapshot(
      inputOf({ 'compose.yaml': 'services:\n  app:\n    build: .\n    ports: ["80"]\n' }),
      '.',
    );
    const d = draft(r);
    expect(d.ok).toBe(false);
    if (!d.ok) expect(d.issues.every((i) => i.code.startsWith('spec.'))).toBe(true);
  });

  it('T-REPO-09: returns issues for an invalid name, target or ttl instead of throwing', () => {
    for (const bad of [
      { name: 'Bad Name', target: 'local' },
      { name: 'ok', target: 'X' },
      { name: 'ok', target: 'local', ttlHours: 0 },
      { name: 'ok', target: 'local', ttlHours: 1.5 },
      { name: 'ok', target: 'local', ttlHours: Number.NaN },
    ]) {
      const d = draft(results['demo-notes'], bad);
      expect(d.ok).toBe(false);
    }
  });

  it('T-REPO-07: removing an edge of the cycle in cycle-manifest through overrides makes the draft succeed', () => {
    const fixed = applyOverrides(results['cycle-manifest'], {
      components: {},
      edges: { add: [], remove: [{ from: 'b', to: 'a' }] },
    });
    const d = okDraft(fixed, { name: 'cycle-fixed', target: 'local' });
    expect(d.spec.spec.components.map((c) => [c.name, 'dependsOn' in c ? c.dependsOn : undefined])).toEqual([
      ['a', ['b']],
      ['b', undefined],
    ]);
  });
});

describe('draftSpecFromAnalysis: no secrets', () => {
  it('T-REPO-06: the malicious draft omits API_KEY, lists it in notes and has none of the secret or README text', () => {
    const d = okDraft(results['malicious']);
    const text = JSON.stringify(d) + specToYaml(d.spec);
    expect(text).not.toContain('example-not-a-real-key');
    expect(text).not.toContain('ignore all previous instructions');
    expect(text).not.toContain('privileged');
    expect(d.spec.spec.components[0]).not.toHaveProperty('env');
    expect(d.notes).toEqual([expect.stringContaining('Set API_KEY on "app"')]);
  });

  it('T-REPO-06: a secret-like literal that reached the analysis is still left out of the draft', () => {
    const r = structuredClone(results['demo-notes']);
    const api = r.components.find((c) => c.name === 'api');
    api?.env.push({ name: 'API_TOKEN', kind: 'literal', value: 'abc', reference: null });
    const d = okDraft(r);
    expect(specToYaml(d.spec)).not.toContain('abc');
    expect(d.notes).toEqual([expect.stringContaining('Set API_TOKEN on "api"')]);
  });

  it('T-REPO-06: every fixture draft that succeeds contains no secret-like literal', () => {
    for (const name of FIXTURE_NAMES) {
      const d = draft(results[name]);
      if (!d.ok) continue;
      for (const c of d.spec.spec.components) {
        if (c.type !== 'container-service') continue;
        for (const [key, source] of Object.entries(c.env ?? {})) {
          if ('value' in source) expect(isSecretLike(key, source.value)).toBe(false);
        }
      }
    }
  });
});

describe('draftSpecFromAnalysis: properties (seeded)', () => {
  const baseName = fc.constantFrom(...FIXTURE_NAMES);
  const options = fc.record(
    {
      name: fc.oneof(fc.constantFrom('notes-preview', 'x'), fc.string({ maxLength: 40 })),
      target: fc.oneof(fc.constantFrom('local', 'simulated'), fc.string({ maxLength: 20 })),
      ttlHours: fc.oneof(fc.integer({ min: -5, max: 200 }), fc.double()),
    },
    { requiredKeys: ['name', 'target'] },
  );

  it('T-REPO-09: draftSpecFromAnalysis never throws, and an ok draft round-trips through parseSpecYaml', () => {
    assertProperty(
      fc.property(baseName, overridesDoc, options, (name, overrides, o) => {
        const effective = applyOverrides(deepFreeze(structuredClone(results[name])), overrides);
        const d = draftSpecFromAnalysis(deepFreeze(structuredClone(effective)), o);
        if (d.ok) {
          const parsed = parseSpecYaml(specToYaml(d.spec));
          expect(parsed.ok).toBe(true);
          expect(specToYaml(d.spec)).not.toContain('example-not-a-real-key');
          expect(JSON.stringify(d.spec)).not.toContain('seed');
        } else {
          expect(d.issues.length).toBeGreaterThan(0);
        }
      }),
    );
  });

  it('T-REPO-09: the same effective analysis always gives byte-identical YAML', () => {
    assertProperty(
      fc.property(baseName, overridesDoc, (name, overrides) => {
        const effective = applyOverrides(results[name], overrides);
        const a = draftSpecFromAnalysis(effective, opts);
        const b = draftSpecFromAnalysis(structuredClone(effective), opts);
        expect(JSON.stringify(b)).toBe(JSON.stringify(a));
        if (a.ok) expect(specToYaml(a.spec)).toBe(specToYaml((b as typeof a).spec));
      }),
    );
  });
});
