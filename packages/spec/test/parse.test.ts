import { describe, expect, it } from 'vitest';
import { parseManifestYaml, parseSpecYaml } from '../src/index.js';
import { edit, fixture, fixtureNames, issuesOf } from './helpers.js';

const MINIMAL = `apiVersion: cloudforge.dev/v1
kind: EnvironmentSpec
metadata: { name: demo }
spec:
  target: local
  components:
    - name: api
      type: container-service
      build: { context: api }
      port: 8080
`;

describe('fixtures', () => {
  it('has the seven fixtures from SAMPLE_APP section 3', () => {
    expect(fixtureNames()).toEqual([
      'cycle.yaml',
      'invalid-unknown-field.yaml',
      'notes-aws-too-cheap.yaml',
      'notes-aws.yaml',
      'notes-local.yaml',
      'notes-sim.yaml',
      'secret-literal.yaml',
    ]);
  });

  it.each(['notes-local.yaml', 'notes-sim.yaml', 'notes-aws.yaml', 'notes-aws-too-cheap.yaml', 'cycle.yaml'])(
    'T-SPEC-01 %s is valid without warnings',
    (name) => {
      const result = parseSpecYaml(fixture(name));
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.warnings).toEqual([]);
    },
  );

  it('T-SPEC-01 invalid-unknown-field.yaml has exactly the two documented issues, in order', () => {
    const result = parseSpecYaml(fixture('invalid-unknown-field.yaml'));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.map((i) => [i.path, i.code, i.severity])).toEqual([
      ['/spec/components/0/port', 'spec.invalid_value', 'error'],
      ['/spec/components/0/privileged', 'spec.unknown_field', 'error'],
    ]);
  });

  it('T-SPEC-01 secret-literal.yaml is valid with one secret-literal warning', () => {
    const result = parseSpecYaml(fixture('secret-literal.yaml'));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatchObject({
      path: '/spec/components/1/env/API_TOKEN',
      code: 'spec.secret_literal_suspected',
      severity: 'warning',
    });
  });

  it('keeps the target-specific fixtures as documented', () => {
    const target = (name: string) => {
      const r = parseSpecYaml(fixture(name));
      return r.ok ? r.spec.spec : undefined;
    };
    expect(target('notes-sim.yaml')?.target).toBe('sim');
    expect(target('notes-aws.yaml')).toMatchObject({
      target: 'aws-sandbox',
      region: 'ap-south-1',
      ttl: { hours: 2 },
      constraints: { maxHourlyCostUsd: '0.10' },
    });
    expect(target('notes-aws-too-cheap.yaml')?.constraints?.maxHourlyCostUsd).toBe('0.001');
  });
});

describe('T-SPEC-01 unsafe or malformed YAML', () => {
  it('rejects input over 64 KiB before parsing it', () => {
    const big = `${MINIMAL}# ${'x'.repeat(65_536)}\n`;
    const result = parseSpecYaml(big);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.map((i) => i.code)).toEqual(['spec.too_large']);
  });

  it('counts bytes, not characters', () => {
    const multibyte = `# ${'é'.repeat(33_000)}\n${MINIMAL}`;
    expect(multibyte.length).toBeLessThan(65_536);
    expect(issuesOf(multibyte)).toEqual([[undefined, 'spec.too_large']]);
  });

  it('accepts a document of exactly 65,536 bytes', () => {
    const padding = 65_536 - new TextEncoder().encode(`${MINIMAL}# \n`).length;
    const text = `${MINIMAL}# ${'x'.repeat(padding)}\n`;
    expect(new TextEncoder().encode(text).length).toBe(65_536);
    expect(parseSpecYaml(text).ok).toBe(true);
  });

  it.each([
    ['an anchor', MINIMAL.replace('build: { context: api }', 'build: &b { context: api }')],
    ['an alias', `${MINIMAL}      env:\n        A: &x { value: a }\n        B: *x\n`],
    ['an explicit tag', MINIMAL.replace('port: 8080', 'port: !!int 8080')],
    ['a custom tag', MINIMAL.replace('port: 8080', 'port: !custom 8080')],
    [
      'a merge key with an alias',
      `${MINIMAL}      env:\n        A: &x { value: a }\n        B:\n          <<: *x\n`,
    ],
  ])('rejects %s with spec.yaml_alias_forbidden and a position', (_label, text) => {
    const result = parseSpecYaml(text);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues[0]?.code).toBe('spec.yaml_alias_forbidden');
    expect(result.issues[0]?.meta).toMatchObject({
      line: expect.any(Number) as number,
      column: expect.any(Number) as number,
    });
  });

  it('rejects duplicate keys with spec.duplicate_key', () => {
    expect(issuesOf(`${MINIMAL}      port: 9090\n`)).toEqual([[undefined, 'spec.duplicate_key']]);
  });

  it('rejects syntax errors with spec.yaml_syntax and does not echo the document', () => {
    const result = parseSpecYaml('secret: [unterminated-value-12345\n');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues[0]?.code).toBe('spec.yaml_syntax');
    expect(JSON.stringify(result.issues)).not.toContain('unterminated-value-12345');
  });

  it.each([
    ['two documents', `${MINIMAL}---\na: 1\n`],
    ['an empty string', ''],
    ['only a comment', '# nothing here\n'],
  ])('rejects %s with spec.yaml_syntax (exactly one document)', (_label, text) => {
    expect(issuesOf(text)).toEqual([[undefined, 'spec.yaml_syntax']]);
  });

  it('rejects nesting deeper than 20 levels', () => {
    const deep = `a: ${'['.repeat(25)}${']'.repeat(25)}`;
    expect(issuesOf(deep)).toEqual([[undefined, 'spec.invalid_value']]);
  });

  it('accepts nesting of exactly 20 levels in the parser (then fails the schema, not the depth check)', () => {
    const twenty = `a: ${'['.repeat(19)}${']'.repeat(19)}`;
    expect(issuesOf(twenty).map(([, code]) => code)).not.toContain('spec.invalid_value');
  });

  it.each([
    ['a scalar document', '5'],
    ['a list document', '- a\n- b\n'],
    ['null', 'null'],
  ])('rejects %s with spec.invalid_type at the root', (_label, text) => {
    expect(issuesOf(text)).toEqual([[undefined, 'spec.invalid_type']]);
  });

  it('does not treat YAML 1.1 words as booleans (core schema)', () => {
    const result = parseSpecYaml(MINIMAL.replace('{ name: demo }', '{ name: yes }'));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.spec.metadata.name).toBe('yes');
  });
});

describe('T-SPEC-01 version and required fields', () => {
  it('maps another apiVersion to spec.unsupported_version', () => {
    expect(issuesOf(edit(['apiVersion'], 'cloudforge.dev/v2'))).toEqual([
      ['/apiVersion', 'spec.unsupported_version'],
    ]);
  });

  it('maps another kind to spec.unsupported_version', () => {
    expect(issuesOf(edit(['kind'], 'ApplicationManifest'))).toEqual([['/kind', 'spec.unsupported_version']]);
  });

  it.each([
    ['apiVersion', ['apiVersion']],
    ['kind', ['kind']],
    ['metadata', ['metadata']],
    ['spec', ['spec']],
    ['spec.target', ['spec', 'target']],
    ['spec.components', ['spec', 'components']],
  ])('reports a missing %s as spec.required', (_label, path) => {
    expect(issuesOf(edit(path, undefined))).toEqual([[`/${path.join('/')}`, 'spec.required']]);
  });

  it('reports the wrong type as spec.invalid_type', () => {
    expect(issuesOf(edit(['spec', 'target'], 5))).toEqual([['/spec/target', 'spec.invalid_type']]);
    expect(issuesOf(edit(['spec', 'components'], 'x'))).toEqual([['/spec/components', 'spec.invalid_type']]);
  });

  it('reports one spec.unknown_field issue per unknown key, with the key in the path', () => {
    const text = edit(['spec', 'extraA'], 1).replace('spec:\n', 'spec:\n  extraB: 2\n');
    expect(issuesOf(text)).toEqual([
      ['/spec/extraA', 'spec.unknown_field'],
      ['/spec/extraB', 'spec.unknown_field'],
    ]);
  });

  it('sorts issues by path then code', () => {
    const text = edit(['spec', 'components', 1, 'port'], 80).replace('metadata:\n', 'metadata:\n  zzz: 1\n');
    const paths = issuesOf(text).map(([path]) => path ?? '');
    expect(paths).toEqual([...paths].sort());
  });
});

describe('T-SPEC-01 secret literal warnings', () => {
  const withEnv = (key: string, source: unknown) => edit(['spec', 'components', 1, 'env', key], source);

  it.each(['API_TOKEN', 'DB_PASSWORD', 'MY_SECRET', 'PRIVATE_KEY', 'STRIPE_API_KEY', 'X_TOKEN_Y'])(
    'warns for a literal value in %s',
    (key) => {
      const result = parseSpecYaml(withEnv(key, { value: 'abc123' }));
      expect(result.ok).toBe(true);
      if (result.ok)
        expect(result.warnings.map((w) => [w.path, w.code])).toEqual([
          [`/spec/components/1/env/${key}`, 'spec.secret_literal_suspected'],
        ]);
    },
  );

  it.each([
    ['an empty literal', 'API_TOKEN', { value: '' }],
    ['a secretRef', 'API_TOKEN', { secretRef: 'demo-api-token' }],
    ['a fromComponent reference', 'DB_PASSWORD', { fromComponent: { name: 'db', output: 'password' } }],
    ['an unrelated key', 'NODE_ENV', { value: 'production' }],
  ])('does not warn for %s', (_label, key, source) => {
    const result = parseSpecYaml(withEnv(key, source));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.warnings).toEqual([]);
  });
});

describe('parseManifestYaml', () => {
  const MANIFEST = `apiVersion: cloudforge.dev/v1
kind: ApplicationManifest
metadata:
  name: demo-notes
components:
  - name: web
    type: container-service
    build: { context: web }
    port: 3000
    expose: public
    healthCheck: { path: / }
    env:
      API_URL: { fromComponent: { name: api, output: internalUrl } }
      API_TOKEN: { value: abc }
    dependsOn: [api]
`;

  it('accepts the documented manifest and reports warnings with manifest paths', () => {
    const result = parseManifestYaml(MANIFEST);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.metadata.name).toBe('demo-notes');
    expect(result.warnings.map((w) => w.path)).toEqual(['/components/0/env/API_TOKEN']);
  });

  it.each([
    ['target', '\ntarget: local\n', '/target'],
    ['ttl', '\nttl: { hours: 2 }\n', '/ttl'],
    ['planningProfile', '\nplanningProfile: balanced\n', '/planningProfile'],
    ['constraints', '\nconstraints: {}\n', '/constraints'],
  ])('rejects %s, which belongs to environments', (_label, extra, path) => {
    const result = parseManifestYaml(MANIFEST + extra);
    expect(result.ok).toBe(false);
    if (!result.ok)
      expect(result.issues.map((i) => [i.path, i.code])).toEqual([[path, 'spec.unknown_field']]);
  });

  it('rejects an EnvironmentSpec document and a spec rejects a manifest', () => {
    const asManifest = parseManifestYaml(MINIMAL);
    expect(asManifest.ok).toBe(false);
    const asSpec = parseSpecYaml(MANIFEST);
    expect(asSpec.ok).toBe(false);
    if (!asSpec.ok) expect(asSpec.issues.map((i) => i.code)).toContain('spec.unsupported_version');
  });

  it('applies the same component rules (limits and duplicates)', () => {
    const component = (name: string) =>
      `  - name: ${name}\n    type: container-service\n    build: { context: x }\n    port: 8080\n`;
    const head =
      'apiVersion: cloudforge.dev/v1\nkind: ApplicationManifest\nmetadata: { name: demo }\ncomponents:\n';
    const dup = parseManifestYaml(head + component('a') + component('a'));
    expect(dup.ok).toBe(false);
    if (!dup.ok)
      expect(dup.issues.map((i) => [i.path, i.code])).toEqual([
        ['/components/1/name', 'spec.duplicate_component'],
      ]);
    const seven = parseManifestYaml(head + ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(component).join(''));
    expect(seven.ok).toBe(false);
    expect(
      parseManifestYaml(
        'apiVersion: cloudforge.dev/v1\nkind: ApplicationManifest\nmetadata: { name: demo }\ncomponents: []\n',
      ).ok,
    ).toBe(false);
  });
});
