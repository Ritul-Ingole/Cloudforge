import { describe, expect, it } from 'vitest';
import {
  applyFormPatch,
  locateIssue,
  minimalChange,
  pointerToOffset,
  pointerToPosition,
  readFormValues,
} from '../src/lib/yaml-positions';
import captured from './fixtures/spec-validations.json';

type Capture = { yaml: string; response: { issues: Parameters<typeof locateIssue>[1][] } };
const real = captured as unknown as Record<string, Capture>;
const cap = (key: string): Capture => {
  const found = real[key];
  if (!found) throw new Error(`missing capture ${key}`);
  return found;
};

const SPEC = `# environment for the notes app
apiVersion: cloudforge.dev/v1
kind: EnvironmentSpec
metadata:
  name: notes
spec:
  target: sim
  ttl:
    hours: 4 # keep short
  planningProfile: balanced
  constraints:
    maxHourlyCostUsd: "0.10"
  components:
    - name: web
      type: container-service
      image: nginx:1.27
      port: 3000
      expose: public
      size: s
      healthCheck:
        path: /healthz
    - name: db
      type: postgres
      postgres:
        version: "17"
`;

function changedLines(before: string, after: string): number[] {
  const a = before.split('\n');
  const b = after.split('\n');
  if (a.length !== b.length) return [-1];
  return a.flatMap((line, i) => (line === b[i] ? [] : [i + 1]));
}

describe('pointerToPosition', () => {
  it('finds nested keys, sequence items and keys with escapes', () => {
    expect(pointerToPosition(SPEC, '/apiVersion')).toEqual({ line: 2, column: 1 });
    expect(pointerToPosition(SPEC, '/spec/ttl/hours')).toEqual({ line: 9, column: 5 });
    expect(pointerToPosition(SPEC, '/spec/components/0/port')).toEqual({ line: 17, column: 7 });
    expect(pointerToPosition(SPEC, '/spec/components/1/postgres/version')).toEqual({ line: 25, column: 9 });
    const escaped = 'spec:\n  env:\n    "A/B~C": 1\n';
    expect(pointerToPosition(escaped, '/spec/env/A~1B~0C')).toEqual({ line: 3, column: 5 });
  });

  it('maps a pointer to a missing key or index to the nearest existing parent', () => {
    expect(pointerToPosition(SPEC, '/spec/components/0/env')).toEqual({ line: 14, column: 7 });
    expect(pointerToPosition(SPEC, '/spec/components/9/port')).toEqual({ line: 13, column: 3 });
    expect(pointerToPosition(SPEC, '/nothing/at/all')).toEqual({ line: 2, column: 1 });
  });

  it('resolves compile issues by component name, quoted or not, and first match wins', () => {
    expect(pointerToPosition(SPEC, '/spec/components/0/port', { component: 'db' })).toEqual({
      line: 22,
      column: 5,
    });
    const quoted = 'spec:\n  components:\n    - name: "api"\n    - name: api\n';
    expect(pointerToPosition(quoted, '', { component: 'api' })).toEqual({ line: 3, column: 5 });
    expect(pointerToPosition(SPEC, '/spec/ttl', { component: 'nope' })).toEqual({ line: 8, column: 3 });
  });

  it('counts columns and offsets in UTF-16 units', () => {
    const text = 'a: "😀"\nb: 1\n';
    expect(pointerToOffset(text, '/b')).toBe(text.indexOf('b:'));
    expect(pointerToPosition(text, '/b')).toEqual({ line: 2, column: 1 });
  });

  it('refuses syntax errors, tags, anchors, aliases, merge keys and large documents', () => {
    expect(pointerToPosition('a: [\n', '/a')).toBeNull();
    expect(pointerToPosition('a: &x 1\nb: 2\n', '/b')).toBeNull();
    expect(pointerToPosition('a: &x 1\nb: *x\n', '/b')).toBeNull();
    expect(pointerToPosition('a: !!str 1\n', '/a')).toBeNull();
    expect(pointerToPosition('a:\n  <<: {b: 1}\n', '/a')).toBeNull();
    expect(pointerToPosition(`a: 1\n#${'x'.repeat(70_000)}\n`, '/a')).toBeNull();
  });
});

describe('locateIssue with real validateSpec responses', () => {
  const lineOf = (key: string, index = 0) => {
    const c = cap(key);
    const issue = c.response.issues[index];
    if (!issue) throw new Error('no issue');
    const at = locateIssue(c.yaml, issue);
    return { at, lineText: c.yaml.split('\n')[at.line - 1] ?? '', issue };
  };

  it('points an unknown field at its key', () => {
    const { at, lineText, issue } = lineOf('unknownField');
    expect(issue.path).toBe('/spec/components/0/bogus');
    expect(lineText.trim()).toBe('bogus: 1');
    expect(at.column).toBe(7);
  });

  it('points a bad port and a missing port at the right place', () => {
    expect(lineOf('badPort').lineText.trim()).toBe('port: 80');
    // The port key does not exist: the nearest parent is the component item.
    expect(lineOf('missingPort').lineText.trim()).toBe('- name: web');
  });

  it('points a secret-literal warning at the env key and a missing target at spec.target', () => {
    const secret = lineOf('secretLiteral');
    expect(secret.issue.severity).toBe('warning');
    expect(secret.lineText.trim()).toBe('API_TOKEN:');
    const target = lineOf('missingTarget');
    expect(target.issue.code).toBe('compile.target_not_found');
    expect(target.lineText.trim()).toBe('target: nope');
  });

  it('uses the parser line and column of a syntax error and of an anchor', () => {
    expect(lineOf('syntax').at).toMatchObject({ line: 2, column: 1 });
    const anchor = lineOf('anchor');
    expect(anchor.issue.code).toBe('spec.yaml_alias_forbidden');
    expect(anchor.at.line).toBe(14);
  });
});

describe('applyFormPatch', () => {
  it('changes exactly one line for each single-field edit and keeps comments', () => {
    const cases: [Parameters<typeof applyFormPatch>[1], number, string][] = [
      [{ ttlHours: 12 }, 9, '    hours: 12 # keep short'],
      [{ planningProfile: 'minimal-cost' }, 10, '  planningProfile: minimal-cost'],
      [{ maxHourlyCostUsd: '0.25' }, 12, '    maxHourlyCostUsd: "0.25"'],
      [{ components: { web: { port: 8080 } } }, 17, '      port: 8080'],
      [{ components: { web: { expose: 'internal' } } }, 18, '      expose: internal'],
      [{ components: { web: { size: 'm' } } }, 19, '      size: m'],
      [{ components: { web: { healthPath: '/ready' } } }, 21, '        path: /ready'],
    ];
    for (const [patch, line, expected] of cases) {
      const out = applyFormPatch(SPEC, patch);
      expect(changedLines(SPEC, out), JSON.stringify(patch)).toEqual([line]);
      expect(out.split('\n')[line - 1]).toBe(expected);
      expect(out.startsWith('# environment for the notes app\n')).toBe(true);
    }
  });

  it('keeps decimal constraints as quoted strings', () => {
    const out = applyFormPatch('spec:\n  constraints:\n    maxTotalCostUsd: 5\n', {
      maxTotalCostUsd: '5.00',
    });
    expect(out).toBe('spec:\n  constraints:\n    maxTotalCostUsd: "5.00"\n');
  });

  it('removes the key of an emptied field, and an emptied parent with it', () => {
    const out = applyFormPatch(SPEC, { ttlHours: null });
    expect(out).not.toContain('ttl:');
    expect(out).not.toContain('hours');
    expect(out.split('\n')).toHaveLength(SPEC.split('\n').length - 2);
    expect(applyFormPatch(SPEC, { components: { web: { size: '' } } })).not.toContain('size: s');
  });

  it('adds a missing field and leaves other fields and comments alone', () => {
    const out = applyFormPatch(SPEC, { components: { db: { size: 'xs' } } });
    expect(out).toContain('    - name: db\n      type: postgres\n');
    expect(out).toContain('size: xs');
    expect(out).toContain('# keep short');
    expect(readFormValues(out)).toMatchObject({ ok: true });
  });

  it('does not reflow long lines and keeps the source layout', () => {
    const long = `spec:\n  components:\n  - name: web\n    image: ${'a'.repeat(150)}\n    port: 3000\n`;
    const out = applyFormPatch(long, { components: { web: { port: 4000 } } });
    expect(changedLines(long, out)).toEqual([5]);
    const wide = 'spec:\n    ttl:\n        hours: 4\n';
    expect(applyFormPatch(wide, { ttlHours: 5 })).toBe('spec:\n    ttl:\n        hours: 5\n');
  });

  it('returns a text with a syntax error or an anchor unchanged', () => {
    expect(applyFormPatch('a: [\n', { ttlHours: 2 })).toBe('a: [\n');
    expect(applyFormPatch('spec: &x {}\n', { ttlHours: 2 })).toBe('spec: &x {}\n');
  });

  it('ignores an unknown component name', () => {
    expect(applyFormPatch(SPEC, { components: { ghost: { port: 1234 } } })).toBe(SPEC);
  });
});

describe('readFormValues', () => {
  it('reads the form fields in YAML order', () => {
    const result = readFormValues(SPEC);
    expect(result).toMatchObject({
      ok: true,
      values: {
        ttlHours: 4,
        planningProfile: 'balanced',
        maxHourlyCostUsd: '0.10',
        maxTotalCostUsd: null,
      },
    });
    if (!result.ok) throw new Error('unreachable');
    expect(result.values.components.map((c) => [c.name, c.port, c.healthPath])).toEqual([
      ['web', 3000, '/healthz'],
      ['db', null, null],
    ]);
  });

  it('explains why the form is off for a syntax error', () => {
    const result = readFormValues('apiVersion: [\n');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(/syntax error.*line 2/i);
  });
});

describe('minimalChange', () => {
  it('returns one replacement with the common prefix and suffix trimmed', () => {
    expect(minimalChange('abc', 'abc')).toBeNull();
    expect(minimalChange('hours: 4\nx', 'hours: 12\nx')).toEqual({ from: 7, to: 8, insert: '12' });
    expect(minimalChange('', 'ab')).toEqual({ from: 0, to: 0, insert: 'ab' });
    expect(minimalChange('ab', '')).toEqual({ from: 0, to: 2, insert: '' });
  });
});
