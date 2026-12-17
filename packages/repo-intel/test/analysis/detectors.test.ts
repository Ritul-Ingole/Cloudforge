import { describe, expect, it } from 'vitest';
import { AnalysisResultSchema, type AnalysisResult } from '@cloudforge/contracts';
import { analyzeSnapshot, type AnalysisInput } from '../../src/index.js';
import { inputOf } from './helpers/fixtures.js';

const run = (input: AnalysisInput): AnalysisResult => AnalysisResultSchema.parse(analyzeSnapshot(input, '.'));
const codes = (r: AnalysisResult) => r.findings.map((f) => f.code);

const MANIFEST = (components: string) =>
  `apiVersion: cloudforge.dev/v1\nkind: ApplicationManifest\nmetadata:\n  name: demo\ncomponents:\n${components}`;

describe('layout precedence', () => {
  it('prefers the manifest over compose and node-single and lists the ignored files', () => {
    const r = run(
      inputOf({
        'cloudforge.yaml': MANIFEST(
          '  - name: app\n    type: container-service\n    build: { context: . }\n    port: 8080\n',
        ),
        'compose.yaml': 'services:\n  x:\n    build: .\n',
        'package.json': '{}',
        Dockerfile: 'FROM node\n',
      }),
    );
    expect(r.layout).toBe('manifest');
    expect(r.findings).toContainEqual(
      expect.objectContaining({
        code: 'analysis.layout_files_ignored',
        severity: 'info',
        meta: { files: ['Dockerfile', 'compose.yaml', 'package.json'] },
      }),
    );
  });

  it('uses the first existing compose file name in precedence order', () => {
    const r = run(
      inputOf({
        'docker-compose.yml': 'services:\n  b:\n    build: .\n    ports: ["80"]\n',
        'compose.yml': 'services:\n  a:\n    build: .\n    ports: ["80"]\n',
      }),
    );
    expect(r.layout).toBe('compose');
    expect(r.components.map((c) => c.name)).toEqual(['a']);
    expect(codes(r)).toContain('analysis.multiple_compose_files');
  });

  it('prefers compose over node-single', () => {
    const r = run(
      inputOf({
        'compose.yaml': 'services:\n  a:\n    build: .\n    ports: ["80"]\n',
        'package.json': '{"name":"n"}',
        Dockerfile: 'EXPOSE 1\n',
      }),
    );
    expect(r.layout).toBe('compose');
    expect(r.findings.filter((f) => f.severity !== 'info')).toEqual([]);
  });

  it('reports both manifest files as ambiguous', () => {
    const r = run(inputOf({ 'cloudforge.yaml': 'a: 1', 'cloudforge.yml': 'a: 1' }));
    expect(r).toMatchObject({ layout: 'none', status: 'unsupported' });
    expect(codes(r)).toEqual(['analysis.ambiguous_manifest']);
  });

  it('needs both package.json and a Dockerfile for node-single', () => {
    expect(run(inputOf({ 'package.json': '{}' })).layout).toBe('none');
    expect(run(inputOf({ Dockerfile: 'FROM x' })).layout).toBe('none');
  });
});

describe('manifest detector', () => {
  const API = '  - name: api\n    type: container-service\n    build: { context: api }\n    port: 8080\n';

  it('reports schema problems as manifest.invalid errors with pointers and gives status unsupported', () => {
    const r = run(
      inputOf({ 'cloudforge.yaml': MANIFEST('  - name: Bad_Name\n    type: container-service\n') }),
    );
    expect(r).toMatchObject({ layout: 'manifest', status: 'unsupported', components: [] });
    expect(r.findings.length).toBeGreaterThan(0);
    expect(r.findings.every((f) => f.code === 'manifest.invalid' && f.severity === 'error')).toBe(true);
    expect(r.findings.some((f) => f.pointer?.startsWith('/components/0'))).toBe(true);
  });

  it('reports missing build contexts, Dockerfiles and seed files as manifest.path_missing', () => {
    const text = MANIFEST(
      `${API}  - name: db\n    type: postgres\n    postgres: { version: "17", seed: { sqlFile: db/seed.sql } }\n`,
    );
    const missing = run(inputOf({ 'cloudforge.yaml': text }));
    expect(missing.findings.filter((f) => f.code === 'manifest.path_missing').map((f) => f.pointer)).toEqual([
      '/components/0/build/context',
      '/components/1/postgres/seed/sqlFile',
    ]);
    const noDockerfile = run(inputOf({ 'cloudforge.yaml': text }, ['api/server.js', 'db/seed.sql']));
    expect(noDockerfile.findings.map((f) => f.message)).toEqual([
      'Dockerfile "api/Dockerfile" does not exist.',
    ]);
    const ok = run(inputOf({ 'cloudforge.yaml': text }, ['api/Dockerfile', 'db/seed.sql']));
    expect(ok.findings).toEqual([]);
  });

  it('drops edges to unknown components with manifest.reference_unresolved', () => {
    const r = run(
      inputOf({ 'cloudforge.yaml': MANIFEST(`${API}    dependsOn: [ghost]\n`) }, ['api/Dockerfile']),
    );
    expect(r.edges).toEqual([]);
    expect(codes(r)).toEqual(['manifest.reference_unresolved']);
  });

  it('keeps dependsOn and reference edges separate and sorted', () => {
    const r = run(
      inputOf(
        {
          'cloudforge.yaml': MANIFEST(
            '  - name: web\n    type: container-service\n    build: { context: web }\n    port: 3000\n' +
              '    env:\n      A: { fromComponent: { name: api, output: internalUrl } }\n      B: { fromComponent: { name: api, output: internalUrl } }\n    dependsOn: [api]\n' +
              API,
          ),
        },
        ['web/Dockerfile', 'api/Dockerfile'],
      ),
    );
    expect(r.edges.map((e) => `${e.from}->${e.to} ${e.kind}`)).toEqual([
      'web->api dependsOn',
      'web->api reference',
    ]);
    expect(r.edges[1]?.evidence).toHaveLength(2);
  });

  it('maps secretRef to requires_input without a warning and stores benign literals', () => {
    const r = run(
      inputOf(
        {
          'cloudforge.yaml': MANIFEST(
            `${API}    env:\n      DB_PASS: { secretRef: db-pass }\n      MODE: { value: prod }\n      EMPTY_TOKEN: { value: "" }\n`,
          ),
        },
        ['api/Dockerfile'],
      ),
    );
    expect(r.components[0]?.env).toEqual([
      { name: 'DB_PASS', kind: 'requires_input', value: null, reference: null },
      { name: 'EMPTY_TOKEN', kind: 'literal', value: '', reference: null },
      { name: 'MODE', kind: 'literal', value: 'prod', reference: null },
    ]);
    expect(r.findings).toEqual([]);
  });
});

describe('node-single detector', () => {
  const pkg = (extra: Record<string, unknown>) => JSON.stringify({ name: '@acme/Svc', ...extra });

  it('prefers EXPOSE (high), then the start script (medium), then 3000 (low)', () => {
    const exposed = run(
      inputOf({
        'package.json': pkg({ scripts: { start: 'PORT=9000 node x' } }),
        Dockerfile: 'FROM n\nEXPOSE 8081/tcp\n',
      }),
    );
    expect(exposed.components[0]).toMatchObject({ name: 'acme-svc', port: 8081, expose: 'public' });
    expect(exposed.components[0]?.fieldConfidence.port).toBe('high');

    const script = run(
      inputOf({ 'package.json': pkg({ scripts: { start: 'node x --port 9000' } }), Dockerfile: 'FROM n\n' }),
    );
    expect(script.components[0]).toMatchObject({ port: 9000 });
    expect(script.components[0]?.fieldConfidence.port).toBe('medium');

    const none = run(inputOf({ 'package.json': pkg({}), Dockerfile: 'FROM n\n' }));
    expect(none.components[0]).toMatchObject({ port: 3000, healthCheck: { path: '/' } });
    expect(none.components[0]?.fieldConfidence).toMatchObject({ port: 'low', healthCheck: 'low' });
  });

  it('defaults the name to app and suggests postgres only for database client libraries', () => {
    const withPg = run(
      inputOf({ 'package.json': JSON.stringify({ dependencies: { knex: '1.0.0' } }), Dockerfile: '' }),
    );
    expect(withPg.components[0]?.name).toBe('app');
    expect(withPg.suggestions).toEqual([
      expect.objectContaining({ code: 'node.add_postgres', component: 'app' }),
    ]);
    const without = run(
      inputOf({ 'package.json': JSON.stringify({ dependencies: { express: '1.0.0' } }), Dockerfile: '' }),
    );
    expect(without.suggestions).toEqual([]);
  });

  it('reports an invalid package.json as an error with status unsupported', () => {
    const r = run(inputOf({ 'package.json': '{nope', Dockerfile: 'FROM n' }));
    expect(r).toMatchObject({ layout: 'node-single', status: 'unsupported' });
    expect(codes(r)).toEqual(['node.package_json_invalid']);
  });
});

describe('evidence ids', () => {
  it('assigns E1..En in (file, pointer, line) order with null pointer and null line first, and remaps references', () => {
    const r = run(
      inputOf({
        'package.json': JSON.stringify({ name: 'svc', scripts: { start: 'node x --port 9000' } }),
        Dockerfile: 'FROM n\n',
      }),
    );
    expect(r.evidence.map((e) => e.id)).toEqual(r.evidence.map((_, i) => `E${String(i + 1)}`));
    const keys = r.evidence.map((e) => [e.file, e.pointer ?? '', e.line ?? 0] as const);
    expect(keys).toEqual(
      [...keys].sort((a, b) => Buffer.compare(Buffer.from(a.join('\0')), Buffer.from(b.join('\0')))),
    );
    const ids = new Set(r.evidence.map((e) => e.id));
    for (const id of r.components.flatMap((c) => c.evidence)) expect(ids.has(id)).toBe(true);
  });

  it('drops evidence that no component or edge uses, so ids have no gaps', () => {
    const r = run(inputOf({ 'cloudforge.yaml': 'not: valid' }));
    expect(r.evidence).toEqual([]);
  });
});
