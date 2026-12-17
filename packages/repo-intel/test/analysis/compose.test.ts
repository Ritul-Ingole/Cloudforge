import { describe, expect, it } from 'vitest';
import { AnalysisResultSchema, type AnalysisResult } from '@cloudforge/contracts';
import { analyzeSnapshot } from '../../src/index.js';
import { healthPathFromTest, parseComposePort, readComposeEnv, urlHost } from '../../src/analysis/compose.js';
import { sanitizeComponentName } from '../../src/analysis/node-single.js';
import { inputOf } from './helpers/fixtures.js';

function analyzeCompose(yaml: string, extra: string[] = []): AnalysisResult {
  return AnalysisResultSchema.parse(analyzeSnapshot(inputOf({ 'compose.yaml': yaml }, extra), '.'));
}

const codes = (r: AnalysisResult) => r.findings.map((f) => f.code);

describe('compose port parsing', () => {
  it.each([
    ['80', 80],
    ['8080:80', 80],
    ['127.0.0.1:8080:80', 80],
    ['8080:80/tcp', 80],
    [3000, 3000],
    ['0.0.0.0:8080:80', 80],
  ])('parses %j as container port %j', (entry, port) => {
    expect(parseComposePort(entry)).toBe(port);
  });

  it.each([['abc'], ['8080-8090:80-90'], ['0'], ['70000'], [null], [1.5], ['1:2:3:4']])(
    'rejects %j',
    (entry) => {
      expect(parseComposePort(entry)).toBeNull();
    },
  );

  it('maps "127.0.0.1:8080:80" to port 80, public', () => {
    const r = analyzeCompose('services:\n  app:\n    build: .\n    ports: ["127.0.0.1:8080:80"]\n');
    expect(r.components[0]).toMatchObject({ name: 'app', port: 80, expose: 'public' });
    expect(r.components[0]?.fieldConfidence.port).toBe('high');
  });

  it('maps expose: ["9000"] to port 9000, internal, and warns about extra ports', () => {
    const r = analyzeCompose(
      'services:\n  a:\n    build: .\n    expose: ["9000"]\n  b:\n    build: ./b\n    ports: ["1000:1000", "2000:2000"]\n',
    );
    expect(r.components.find((c) => c.name === 'a')).toMatchObject({ port: 9000, expose: 'internal' });
    expect(r.components.find((c) => c.name === 'b')).toMatchObject({ port: 1000, expose: 'public' });
    expect(codes(r)).toContain('compose.extra_ports_ignored');
  });

  it('warns and leaves the port empty when none is declared', () => {
    const r = analyzeCompose('services:\n  a:\n    build: .\n');
    expect(r.components[0]?.port).toBeNull();
    expect(r.components[0]?.fieldConfidence.port).toBeUndefined();
    expect(codes(r)).toContain('compose.port_missing');
  });
});

describe('compose environment', () => {
  it('reads map and list forms; a bare list name has no value', () => {
    expect(readComposeEnv({ A: '1', B: 2, C: true, D: null })).toEqual([
      { name: 'A', value: '1', path: ['A'] },
      { name: 'B', value: '2', path: ['B'] },
      { name: 'C', value: 'true', path: ['C'] },
      { name: 'D', value: null, path: ['D'] },
    ]);
    expect(readComposeEnv(['A=1', 'B', 'C=x=y'])).toEqual([
      { name: 'A', value: '1', path: [0] },
      { name: 'B', value: null, path: [1] },
      { name: 'C', value: 'x=y', path: [2] },
    ]);
  });

  it('gives requires_input for the list entry "B" and a literal for "A=1"', () => {
    const r = analyzeCompose(
      'services:\n  app:\n    build: .\n    ports: ["80"]\n    environment: ["A=1", "B"]\n',
    );
    expect(r.components[0]?.env).toEqual([
      { name: 'A', kind: 'literal', value: '1', reference: null },
      { name: 'B', kind: 'requires_input', value: null, reference: null },
    ]);
  });

  it('marks interpolated values requires_input with a warning', () => {
    const r = analyzeCompose('services:\n  app:\n    build: .\n    environment:\n      URL: ${BASE}/x\n');
    expect(r.components[0]?.env).toEqual([
      { name: 'URL', kind: 'requires_input', value: null, reference: null },
    ]);
    expect(codes(r)).toContain('compose.interpolation_unsupported');
    expect(JSON.stringify(r)).not.toContain('BASE');
  });

  it('replaces secret-like literals and warns without echoing the value', () => {
    const r = analyzeCompose(
      'services:\n  app:\n    build: .\n    environment:\n      STRIPE_TOKEN: sk_live_value_123\n',
    );
    expect(r.components[0]?.env[0]).toEqual({
      name: 'STRIPE_TOKEN',
      kind: 'requires_input',
      value: null,
      reference: null,
    });
    expect(codes(r)).toContain('analysis.secret_like_value');
    expect(JSON.stringify(r)).not.toContain('sk_live_value_123');
  });

  it.each([
    ['postgres://u:p@db:5432/x', 'db'],
    ['http://DB:8080', 'db'],
    ['https://example.com/path', 'example.com'],
    ['not a url', null],
    ['db:5432', null],
  ])('urlHost(%j) is %j', (value, host) => {
    expect(urlHost(value)).toBe(host);
  });

  it('infers edges and references from env hosts: postgres gives connectionUrl, services internalUrl', () => {
    const r = analyzeCompose(
      'services:\n  web:\n    build: ./web\n    environment:\n      API: http://api:8080\n      DB: postgres://a:b@db:5432/x\n' +
        '  api:\n    build: ./api\n  db:\n    image: postgres:17\n',
    );
    const web = r.components.find((c) => c.name === 'web');
    expect(web?.env).toEqual([
      { name: 'API', kind: 'reference', value: null, reference: { component: 'api', output: 'internalUrl' } },
      { name: 'DB', kind: 'reference', value: null, reference: { component: 'db', output: 'connectionUrl' } },
    ]);
    expect(r.edges.map((e) => `${e.from}->${e.to} ${e.kind} ${e.provenance} ${e.confidence}`)).toEqual([
      'web->api reference inferred.env_host medium',
      'web->db reference inferred.env_host medium',
    ]);
  });

  it('does not create a self reference', () => {
    const r = analyzeCompose(
      'services:\n  api:\n    build: .\n    environment:\n      SELF: http://api:8080\n',
    );
    expect(r.edges).toEqual([]);
    expect(r.components[0]?.env[0]?.kind).toBe('literal');
  });
});

describe('compose health checks', () => {
  it.each([
    [['CMD', 'wget', '-qO-', 'http://localhost:8080/healthz'], '/healthz'],
    ['curl -f http://127.0.0.1:3000/ready || exit 1', '/ready'],
    ['curl http://localhost:3000', '/'],
    ['curl http://localhost:3000/a?x=1', '/a'],
    [['CMD', 'true'], null],
    [undefined, null],
  ])('healthPathFromTest(%j) is %j', (test, path) => {
    expect(healthPathFromTest(test)).toBe(path);
  });

  it('uses "/" with low confidence when no health check can be parsed', () => {
    const r = analyzeCompose('services:\n  a:\n    build: .\n    ports: ["80"]\n');
    expect(r.components[0]?.healthCheck).toEqual({ path: '/' });
    expect(r.components[0]?.fieldConfidence.healthCheck).toBe('low');
  });
});

describe('compose service mapping', () => {
  it.each([['postgres:17'], ['postgres:17-alpine']])(
    'maps image %s to a postgres component and ignores the password',
    (image) => {
      const r = analyzeCompose(
        `services:\n  db:\n    image: ${image}\n    environment:\n      POSTGRES_DB: notes\n      POSTGRES_USER: me\n      POSTGRES_PASSWORD: pw\n`,
      );
      expect(r.components[0]).toMatchObject({
        type: 'postgres',
        port: 5432,
        expose: 'internal',
        postgres: { database: 'notes', user: 'me' },
      });
      expect(codes(r)).toContain('compose.password_ignored');
      expect(JSON.stringify(r)).not.toContain('"pw"');
    },
  );

  it.each([['postgres:16'], ['redis:7'], ['nginx']])('skips unsupported image %s with a warning', (image) => {
    const r = analyzeCompose(`services:\n  x:\n    image: ${image}\n  a:\n    build: .\n`);
    expect(r.components.map((c) => c.name)).toEqual(['a']);
    expect(codes(r)).toContain('compose.image_unsupported');
  });

  it('warns for every ignored key and lists it', () => {
    const r = analyzeCompose(
      'services:\n  a:\n    build: .\n    volumes: ["x:/y"]\n    command: run\n    x-extra: 1\n    privileged: true\n',
    );
    const ignored = r.findings.filter((f) => f.code === 'compose.key_ignored');
    expect(ignored.map((f) => f.meta?.['key'])).toEqual(['command', 'privileged', 'volumes', 'x-extra']);
    expect(ignored.every((f) => f.severity === 'warning')).toBe(true);
  });

  it('reads depends_on in list and map forms and drops unsupported targets with a warning', () => {
    const r = analyzeCompose(
      'services:\n  a:\n    build: .\n    depends_on: [b, cache]\n  b:\n    build: ./b\n    depends_on:\n      c:\n        condition: service_healthy\n  c:\n    image: postgres:17\n  cache:\n    image: redis:7\n',
    );
    expect(r.edges.map((e) => `${e.from}->${e.to}`)).toEqual(['a->b', 'b->c']);
    expect(codes(r)).toContain('compose.dependency_skipped');
  });

  it('rejects an unsafe build path without producing a component', () => {
    const r = analyzeCompose('services:\n  a:\n    build: ../outside\n  b:\n    build: ./b\n');
    expect(r.components.map((c) => c.name)).toEqual(['b']);
    expect(codes(r)).toContain('compose.path_invalid');
  });

  it('caps every confidence at medium when several compose files exist', () => {
    const r = AnalysisResultSchema.parse(
      analyzeSnapshot(
        inputOf(
          {
            'compose.yaml':
              'services:\n  a:\n    build: .\n    ports: ["80"]\n    depends_on: [b]\n  b:\n    build: ./b\n',
          },
          ['compose.yml'],
        ),
        '.',
      ),
    );
    expect(codes(r)).toContain('analysis.multiple_compose_files');
    expect(r.components.every((c) => c.confidence === 'medium')).toBe(true);
    expect(r.components.flatMap((c) => Object.values(c.fieldConfidence)).includes('high')).toBe(false);
    expect(r.edges.every((e) => e.confidence === 'medium')).toBe(true);
  });
});

describe('compose name sanitization', () => {
  it.each([
    ['API_Server', 'api-server'],
    ['@acme/hello-svc', 'acme-hello-svc'],
    ['a'.repeat(30), 'a'.repeat(20)],
    ['x.y z', 'x-y-z'],
    ['___', 'fb'],
  ])('sanitizeComponentName(%j) is %j', (raw, name) => {
    expect(sanitizeComponentName(raw, 'fb')).toBe(name);
  });

  it('reports a collision as an error and gives status unsupported', () => {
    const r = analyzeCompose(
      'services:\n  My_App:\n    build: .\n  my-app:\n    build: ./b\n  other:\n    build: ./o\n',
    );
    expect(r.status).toBe('unsupported');
    expect(r.components).toEqual([]);
    expect(r.findings).toContainEqual(
      expect.objectContaining({
        code: 'compose.name_collision',
        severity: 'error',
        meta: { name: 'my-app', services: ['My_App', 'my-app'] },
      }),
    );
  });

  it('accepts six services and rejects seven with compose.too_many_services', () => {
    const services = (n: number) =>
      `services:\n${Array.from({ length: n }, (_, i) => `  s${String(i)}:\n    build: ./s${String(i)}\n`).join('')}`;
    expect(analyzeCompose(services(6)).status).toBe('succeeded');
    const seven = analyzeCompose(services(7));
    expect(seven.status).toBe('unsupported');
    expect(codes(seven)).toEqual(['compose.too_many_services']);
  });

  it('counts only supported services toward the limit', () => {
    const skipped = Array.from({ length: 3 }, (_, i) => `  r${String(i)}:\n    image: redis:7\n`).join('');
    const built = Array.from({ length: 6 }, (_, i) => `  s${String(i)}:\n    build: ./s${String(i)}\n`).join(
      '',
    );
    expect(analyzeCompose(`services:\n${skipped}${built}`).status).toBe('succeeded');
  });
});

describe('compose YAML safety', () => {
  it('rejects anchors and aliases with compose.yaml_unsupported_feature and status unsupported', () => {
    const r = analyzeCompose(
      'x-common: &common\n  restart: always\nservices:\n  a:\n    <<: *common\n    build: .\n',
    );
    expect(r.status).toBe('unsupported');
    expect(r.components).toEqual([]);
    expect(r.findings).toEqual([
      expect.objectContaining({ code: 'compose.yaml_unsupported_feature', severity: 'error' }),
    ]);
  });

  it('rejects a plain alias reference', () => {
    const r = analyzeCompose('services:\n  a: &x\n    build: .\n  b: *x\n');
    expect(codes(r)).toEqual(['compose.yaml_unsupported_feature']);
  });

  it('rejects a document larger than 64 KiB', () => {
    const r = analyzeCompose(`services:\n  a:\n    build: .\n# ${'x'.repeat(70_000)}\n`);
    expect(r.status).toBe('unsupported');
    expect(codes(r)).toEqual(['compose.invalid']);
  });

  it.each([
    ['services: [\n'],
    ['just text'],
    ['- a\n- b\n'],
    ['services:\n  a: 1\n  a: 2\n'],
    ['a: 1\n---\nb: 2\n'],
  ])('reports compose.invalid for %j', (text) => {
    const r = analyzeCompose(text);
    expect(r.status).toBe('unsupported');
    expect(codes(r)[0]).toBe('compose.invalid');
  });
});
