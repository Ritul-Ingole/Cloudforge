import { describe, expect, it } from 'vitest';
import { parseSpecYaml } from '../src/index.js';
import { edit, issuesOf } from './helpers.js';
import type { Segment } from './helpers.js';

// Components in the base spec (notes-local): 0 = web, 1 = api (container-service), 2 = db (postgres).
const api = (...rest: Segment[]): Segment[] => ['spec', 'components', 1, ...rest];
const db = (...rest: Segment[]): Segment[] => ['spec', 'components', 2, ...rest];
const ptr = (path: Segment[]) => path.map((s) => `/${String(s)}`).join('');

type Case = [label: string, path: Segment[], value: unknown, expected: string];

/** `expected` is "ok" or "<pointer> <code>" (exactly one issue). Pointer defaults to the edited path. */
function run(cases: Case[]): void {
  it.each(cases)('%s', (_label, path, value, expected) => {
    const text = edit(path, value);
    if (expected === 'ok') {
      expect(parseSpecYaml(text).ok).toBe(true);
      return;
    }
    const [pointer, code] = expected.startsWith('/') ? expected.split(' ') : [ptr(path), expected];
    expect(issuesOf(text)).toEqual([[pointer, code]]);
  });
}

const HEX64 = 'a'.repeat(64);

describe('T-SPEC-01 metadata and spec header', () => {
  run([
    ['name of 2 characters', ['metadata', 'name'], 'ab', 'ok'],
    ['name of 32 characters', ['metadata', 'name'], `a${'b'.repeat(30)}c`, 'ok'],
    ['name of 1 character', ['metadata', 'name'], 'a', 'spec.invalid_name'],
    ['name of 33 characters', ['metadata', 'name'], `a${'b'.repeat(31)}c`, 'spec.invalid_name'],
    ['uppercase name', ['metadata', 'name'], 'Notes', 'spec.invalid_name'],
    ['name starting with a digit', ['metadata', 'name'], '1abc', 'spec.invalid_name'],
    ['name ending with a dash', ['metadata', 'name'], 'abc-', 'spec.invalid_name'],
    ['name with an underscore', ['metadata', 'name'], 'a_b', 'spec.invalid_name'],
    ['description of 200 characters', ['metadata', 'description'], 'd'.repeat(200), 'ok'],
    ['description of 201 characters', ['metadata', 'description'], 'd'.repeat(201), 'spec.invalid_value'],
    ['unknown metadata field', ['metadata', 'owner'], 'me', 'spec.unknown_field'],
    ['target aws-sandbox', ['spec', 'target'], 'aws-sandbox', 'ok'],
    ['uppercase target', ['spec', 'target'], 'Local', 'spec.invalid_value'],
    ['region ap-south-1', ['spec', 'region'], 'ap-south-1', 'ok'],
    ['region that is not an AWS region', ['spec', 'region'], 'mumbai', 'spec.invalid_value'],
    ['ttl of 1 hour', ['spec', 'ttl', 'hours'], 1, 'ok'],
    ['ttl of 168 hours', ['spec', 'ttl', 'hours'], 168, 'ok'],
    ['ttl of 0 hours', ['spec', 'ttl', 'hours'], 0, 'spec.invalid_value'],
    ['ttl of 169 hours', ['spec', 'ttl', 'hours'], 169, 'spec.invalid_value'],
    ['fractional ttl', ['spec', 'ttl', 'hours'], 1.5, 'spec.invalid_value'],
    ['ttl as a string', ['spec', 'ttl', 'hours'], '4', 'spec.invalid_type'],
    ['empty ttl object', ['spec', 'ttl'], {}, 'ok'],
    ['unknown ttl field', ['spec', 'ttl', 'days'], 1, 'spec.unknown_field'],
    ['balanced profile', ['spec', 'planningProfile'], 'balanced', 'ok'],
    ['minimal-cost profile', ['spec', 'planningProfile'], 'minimal-cost', 'ok'],
    ['weighted profile (not in v1)', ['spec', 'planningProfile'], 'weighted', 'spec.invalid_value'],
  ]);
});

describe('T-SPEC-01 cost constraints', () => {
  const hourly = ['spec', 'constraints', 'maxHourlyCostUsd'];
  const total = ['spec', 'constraints', 'maxTotalCostUsd'];
  run([
    ['hourly "0.50"', hourly, '0.50', 'ok'],
    ['total "10"', total, '10', 'ok'],
    ['smallest positive "0.000001"', hourly, '0.000001', 'ok'],
    ['zero', hourly, '0', 'spec.invalid_value'],
    ['zero with fraction', hourly, '0.000', 'spec.invalid_value'],
    ['negative', hourly, '-1', 'spec.invalid_value'],
    ['seven decimal places', hourly, '0.0000001', 'spec.invalid_value'],
    ['exponent form', total, '1e3', 'spec.invalid_value'],
    ['number instead of string', hourly, 0.5, 'spec.invalid_type'],
    ['unknown constraint', ['spec', 'constraints', 'maxDailyCostUsd'], '1', 'spec.unknown_field'],
  ]);
});

describe('T-SPEC-01 components list', () => {
  const component = (name: string) => ({
    name,
    type: 'container-service',
    build: { context: name },
    port: 8080,
  });

  it('accepts 1 to 6 components', () => {
    expect(parseSpecYaml(edit(['spec', 'components'], [component('a')])).ok).toBe(true);
    const six = ['a', 'b', 'c', 'd', 'e', 'f'].map(component);
    expect(parseSpecYaml(edit(['spec', 'components'], six)).ok).toBe(true);
  });

  it('rejects 0 and 7 components', () => {
    expect(issuesOf(edit(['spec', 'components'], []))).toEqual([['/spec/components', 'spec.invalid_value']]);
    const seven = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(component);
    expect(issuesOf(edit(['spec', 'components'], seven))).toEqual([
      ['/spec/components', 'spec.invalid_value'],
    ]);
  });

  it('reports a repeated component name at the second occurrence', () => {
    const text = edit(['spec', 'components'], [component('a'), component('b'), component('a')]);
    expect(issuesOf(text)).toEqual([['/spec/components/2/name', 'spec.duplicate_component']]);
  });

  run([
    ['single-letter component name', api('name'), 'a', 'ok'],
    ['component name of 20 characters', api('name'), `a${'b'.repeat(18)}c`, 'ok'],
    ['component name of 21 characters', api('name'), `a${'b'.repeat(19)}c`, 'spec.invalid_name'],
    ['uppercase component name', api('name'), 'Api', 'spec.invalid_name'],
    ['component name with a dot', api('name'), 'a.b', 'spec.invalid_name'],
    ['unknown component type', api('type'), 'lambda', 'spec.invalid_value'],
    ['missing component type', api('type'), undefined, 'spec.required'],
    ['unknown component field', api('privileged'), true, 'spec.unknown_field'],
  ]);
});

describe('T-SPEC-01 container-service fields', () => {
  run([
    ['build context "."', api('build', 'context'), '.', 'ok'],
    ['build context with ./ prefix', api('build', 'context'), './services/api', 'ok'],
    ['absolute build context', api('build', 'context'), '/srv/api', 'spec.path_invalid'],
    ['build context with ..', api('build', 'context'), '../api', 'spec.path_invalid'],
    ['build context with a .. segment inside', api('build', 'context'), 'a/../b', 'spec.path_invalid'],
    ['build context with a backslash', api('build', 'context'), 'a\\b', 'spec.path_invalid'],
    ['build context with a NUL byte', api('build', 'context'), 'a\0b', 'spec.path_invalid'],
    ['build context of 256 characters', api('build', 'context'), 'a'.repeat(256), 'spec.path_invalid'],
    ['empty build context', api('build', 'context'), '', 'spec.path_invalid'],
    ['dockerfile in a sub folder', api('build', 'dockerfile'), 'docker/Dockerfile.dev', 'ok'],
    ['dockerfile "."', api('build', 'dockerfile'), '.', 'spec.path_invalid'],
    ['absolute dockerfile', api('build', 'dockerfile'), '/Dockerfile', 'spec.path_invalid'],
    ['unknown build field', api('build', 'args'), {}, 'spec.unknown_field'],
    ['port 1024', api('port'), 1024, 'ok'],
    ['port 65535', api('port'), 65535, 'ok'],
    ['port 1023', api('port'), 1023, 'spec.invalid_value'],
    ['port 80', api('port'), 80, 'spec.invalid_value'],
    ['port 65536', api('port'), 65536, 'spec.invalid_value'],
    ['fractional port', api('port'), 8080.5, 'spec.invalid_value'],
    ['port as a string', api('port'), '8080', 'spec.invalid_type'],
    ['missing port', api('port'), undefined, 'spec.required'],
    ['expose public', api('expose'), 'public', 'ok'],
    ['expose external', api('expose'), 'external', 'spec.invalid_value'],
    ['size xs', api('size'), 'xs', 'ok'],
    ['size m', api('size'), 'm', 'ok'],
    ['size l', api('size'), 'l', 'spec.invalid_value'],
    ['dependsOn with names', api('dependsOn'), ['db', 'web'], 'ok'],
    ['dependsOn as a string', api('dependsOn'), 'db', 'spec.invalid_type'],
    ['empty dependsOn name', api('dependsOn', 0), '', 'spec.invalid_value'],
  ]);

  describe('build or image', () => {
    it('accepts an image instead of a build', () => {
      const text = edit(api('build'), undefined).replace('port: 8080', 'image: nginx:1.27\n      port: 8080');
      expect(parseSpecYaml(text).ok).toBe(true);
    });

    it('rejects a component with both build and image', () => {
      expect(issuesOf(edit(api('image'), 'nginx:1.27'))).toEqual([
        ['/spec/components/1', 'spec.invalid_value'],
      ]);
    });

    it('rejects a component with neither build nor image', () => {
      expect(issuesOf(edit(api('build'), undefined))).toEqual([['/spec/components/1', 'spec.invalid_value']]);
    });

    it.each([
      ['repo:tag', 'nginx:1.27', true],
      ['registry path with a tag', 'ghcr.io/acme/app:v1.2.3-rc1', true],
      ['registry with a port', 'localhost:5000/app:latest', true],
      ['digest form', `ghcr.io/acme/app@sha256:${HEX64}`, true],
      ['no tag or digest', 'nginx', false],
      ['uppercase repository', 'Nginx:1', false],
      ['short digest', 'app@sha256:abc', false],
      ['uppercase digest', `app@sha256:${HEX64.toUpperCase()}`, false],
      ['spaces', 'my app:1', false],
      ['201 characters', `${'a'.repeat(197)}:tag`, false],
    ])('image %s', (_label, image, valid) => {
      const text = edit(api('build'), undefined).replace(
        'port: 8080',
        `image: ${JSON.stringify(image)}\n      port: 8080`,
      );
      const result = parseSpecYaml(text);
      expect(result.ok).toBe(valid);
      if (!result.ok)
        expect(result.issues.map((i) => [i.path, i.code])).toEqual([
          ['/spec/components/1/image', 'spec.invalid_value'],
        ]);
    });
  });
});

describe('T-SPEC-01 health check', () => {
  const hc = (key: string) => api('healthCheck', key);
  run([
    ['path "/"', hc('path'), '/', 'ok'],
    ['path without a leading slash', hc('path'), 'healthz', 'spec.invalid_value'],
    ['path of 200 characters', hc('path'), `/${'a'.repeat(199)}`, 'ok'],
    ['path of 201 characters', hc('path'), `/${'a'.repeat(200)}`, 'spec.invalid_value'],
    ['missing path', hc('path'), undefined, 'spec.required'],
    ['expectStatus 200', hc('expectStatus'), 200, 'ok'],
    ['expectStatus 399', hc('expectStatus'), 399, 'ok'],
    ['expectStatus 199', hc('expectStatus'), 199, 'spec.invalid_value'],
    ['expectStatus 400', hc('expectStatus'), 400, 'spec.invalid_value'],
    ['intervalSeconds 2', hc('intervalSeconds'), 2, 'ok'],
    ['intervalSeconds 60', hc('intervalSeconds'), 60, 'ok'],
    ['intervalSeconds 1', hc('intervalSeconds'), 1, 'spec.invalid_value'],
    ['intervalSeconds 61', hc('intervalSeconds'), 61, 'spec.invalid_value'],
    ['timeoutSeconds 1', hc('timeoutSeconds'), 1, 'ok'],
    ['timeoutSeconds 30', hc('timeoutSeconds'), 30, 'ok'],
    ['timeoutSeconds 0', hc('timeoutSeconds'), 0, 'spec.invalid_value'],
    ['timeoutSeconds 31', hc('timeoutSeconds'), 31, 'spec.invalid_value'],
    ['startPeriodSeconds 0', hc('startPeriodSeconds'), 0, 'ok'],
    ['startPeriodSeconds 300', hc('startPeriodSeconds'), 300, 'ok'],
    ['startPeriodSeconds -1', hc('startPeriodSeconds'), -1, 'spec.invalid_value'],
    ['startPeriodSeconds 301', hc('startPeriodSeconds'), 301, 'spec.invalid_value'],
    ['healthyThreshold 1', hc('healthyThreshold'), 1, 'ok'],
    ['healthyThreshold 5', hc('healthyThreshold'), 5, 'ok'],
    ['healthyThreshold 0', hc('healthyThreshold'), 0, 'spec.invalid_value'],
    ['healthyThreshold 6', hc('healthyThreshold'), 6, 'spec.invalid_value'],
    ['unknown health check field', hc('command'), 'curl x', 'spec.unknown_field'],
  ]);
});

describe('T-SPEC-01 environment variables', () => {
  const env = (name: string, ...rest: Segment[]): Segment[] => api('env', name, ...rest);
  run([
    ['key "A"', env('A'), { value: 'x' }, 'ok'],
    ['key starting with an underscore', env('_A'), { value: 'x' }, 'ok'],
    ['key of 64 characters', env('A'.repeat(64)), { value: 'x' }, 'ok'],
    ['key of 65 characters', env('A'.repeat(65)), { value: 'x' }, 'spec.invalid_value'],
    ['lowercase key', env('lower'), { value: 'x' }, 'spec.invalid_value'],
    ['key starting with a digit', env('1A'), { value: 'x' }, 'spec.invalid_value'],
    ['reserved CF_ prefix', env('CF_TOKEN'), { value: 'x' }, 'spec.reserved_env_name'],
    ['reserved AWS_ prefix', env('AWS_REGION'), { value: 'x' }, 'spec.reserved_env_name'],
    ['reserved ECS_ prefix', env('ECS_CLUSTER'), { value: 'x' }, 'spec.reserved_env_name'],
    ['key that only contains a reserved word', env('MY_CF_VALUE'), { value: 'x' }, 'ok'],
    ['literal of 4096 characters', env('A', 'value'), 'v'.repeat(4096), 'ok'],
    ['literal of 4097 characters', env('A', 'value'), 'v'.repeat(4097), 'spec.invalid_value'],
    ['literal that is a number', env('A', 'value'), 1, 'spec.invalid_type'],
    ['secretRef', env('A'), { secretRef: 'demo-api-token' }, 'ok'],
    ['secretRef with uppercase', env('A', 'secretRef'), 'Demo', 'spec.invalid_value'],
    ['secretRef of one character', env('A', 'secretRef'), 'a', 'spec.invalid_value'],
    ['fromComponent', env('A'), { fromComponent: { name: 'db', output: 'connectionUrl' } }, 'ok'],
    [
      'fromComponent without output',
      env('A'),
      { fromComponent: { name: 'db' } },
      '/spec/components/1/env/A/fromComponent/output spec.required',
    ],
    [
      'fromComponent with an extra key',
      env('A'),
      { fromComponent: { name: 'db', output: 'host', port: 1 } },
      '/spec/components/1/env/A/fromComponent/port spec.unknown_field',
    ],
    ['two forms at once', env('A'), { value: 'x', secretRef: 'abc' }, 'spec.invalid_value'],
    ['no form at all', env('A'), {}, 'spec.invalid_value'],
    ['an unknown form', env('A'), { file: 'x' }, 'spec.invalid_value'],
    [
      'an extra key next to a valid form',
      env('A'),
      { value: 'x', extra: 1 },
      '/spec/components/1/env/A/extra spec.unknown_field',
    ],
    ['a plain string instead of an object', env('A'), 'x', 'spec.invalid_type'],
  ]);

  it('accepts 50 entries and rejects 51', () => {
    const many = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, i) => [`VAR_${String(i)}`, { value: 'x' }]));
    expect(parseSpecYaml(edit(api('env'), many(50))).ok).toBe(true);
    expect(issuesOf(edit(api('env'), many(51)))).toEqual([['/spec/components/1/env', 'spec.invalid_value']]);
  });

  it('reports a bad value inside the branch the author meant', () => {
    expect(issuesOf(edit(env('A'), { value: 1 }))).toEqual([
      ['/spec/components/1/env/A/value', 'spec.invalid_type'],
    ]);
    expect(issuesOf(edit(env('A'), { secretRef: 5 }))).toEqual([
      ['/spec/components/1/env/A/secretRef', 'spec.invalid_type'],
    ]);
  });
});

describe('T-SPEC-01 postgres component', () => {
  run([
    ['version "17"', db('postgres', 'version'), '17', 'ok'],
    ['version "16"', db('postgres', 'version'), '16', 'spec.invalid_value'],
    ['numeric version 17', db('postgres', 'version'), 17, 'spec.invalid_value'],
    ['missing version', db('postgres', 'version'), undefined, 'spec.required'],
    ['missing postgres block', db('postgres'), undefined, 'spec.required'],
    ['database name of 31 characters', db('postgres', 'database'), `a${'b'.repeat(30)}`, 'ok'],
    [
      'database name of 32 characters',
      db('postgres', 'database'),
      `a${'b'.repeat(31)}`,
      'spec.invalid_value',
    ],
    ['database name with a dash', db('postgres', 'database'), 'my-db', 'spec.invalid_value'],
    ['database name with an underscore', db('postgres', 'database'), 'my_db', 'ok'],
    ['uppercase user', db('postgres', 'user'), 'Notes', 'spec.invalid_value'],
    ['seed file in a sub folder', db('postgres', 'seed', 'sqlFile'), 'db/seed.sql', 'ok'],
    ['seed file that is not .sql', db('postgres', 'seed', 'sqlFile'), 'db/seed.txt', 'spec.path_invalid'],
    ['absolute seed file', db('postgres', 'seed', 'sqlFile'), '/seed.sql', 'spec.path_invalid'],
    ['seed file with ..', db('postgres', 'seed', 'sqlFile'), '../seed.sql', 'spec.path_invalid'],
    ['seed path that is a folder dot', db('postgres', 'seed', 'sqlFile'), '.', 'spec.path_invalid'],
    ['expose internal', db('expose'), 'internal', 'ok'],
    ['expose public (never allowed)', db('expose'), 'public', 'spec.invalid_value'],
    ['size s', db('size'), 's', 'ok'],
    ['port on a postgres component', db('port'), 5432, 'spec.unknown_field'],
    ['build on a postgres component', db('build'), { context: 'x' }, 'spec.unknown_field'],
    ['image on a postgres component', db('image'), 'postgres:17', 'spec.unknown_field'],
    ['env on a postgres component', db('env'), {}, 'spec.unknown_field'],
    ['healthCheck on a postgres component', db('healthCheck'), { path: '/' }, 'spec.unknown_field'],
    ['dependsOn on a postgres component', db('dependsOn'), ['web'], 'spec.unknown_field'],
  ]);
});

describe('prohibited features have no schema field (ENV_SPEC 2.2)', () => {
  it.each([
    'command',
    'entrypoint',
    'privileged',
    'capabilities',
    'hostNetwork',
    'volumes',
    'replicas',
    'resources',
    'hooks',
    'buildArgs',
  ])('rejects %s on a container-service as spec.unknown_field', (field) => {
    expect(issuesOf(edit(api(field), 'x'))).toEqual([[`/spec/components/1/${field}`, 'spec.unknown_field']]);
  });
});
