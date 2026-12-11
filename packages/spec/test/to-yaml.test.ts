import { describe, expect, it } from 'vitest';
import { parseSpecYaml, specToYaml } from '../src/index.js';
import type { EnvironmentSpecV1 } from '../src/index.js';
import { fixture } from './helpers.js';

function parseOk(text: string): EnvironmentSpecV1 {
  const result = parseSpecYaml(text);
  if (!result.ok) throw new Error(`invalid spec: ${JSON.stringify(result.issues)}`);
  return result.spec;
}

const VALID = ['notes-local', 'notes-sim', 'notes-aws', 'notes-aws-too-cheap', 'secret-literal', 'cycle'];

describe('specToYaml', () => {
  it.each(VALID)('round-trips %s.yaml to an equal spec', (name) => {
    const spec = parseOk(fixture(`${name}.yaml`));
    expect(parseOk(specToYaml(spec))).toEqual(spec);
  });

  it.each(VALID)('is stable: serializing the re-parsed spec gives the same text for %s.yaml', (name) => {
    const text = specToYaml(parseOk(fixture(`${name}.yaml`)));
    expect(specToYaml(parseOk(text))).toBe(text);
  });

  it('writes the documented key order', () => {
    const text = specToYaml(parseOk(fixture('notes-aws.yaml')));
    const topLevel = text.split('\n').filter((line) => /^[a-zA-Z]/.test(line));
    expect(topLevel).toEqual([
      'apiVersion: cloudforge.dev/v1',
      'kind: EnvironmentSpec',
      'metadata:',
      'spec:',
    ]);
    const specKeys = text
      .split('\n')
      .filter((line) => /^ {2}[a-zA-Z]+:/.test(line) && !line.startsWith('  - '))
      .map((l) => l.trim().split(':')[0]);
    expect(specKeys).toEqual(['name', 'target', 'region', 'ttl', 'constraints', 'components']);
    const api = text.slice(text.indexOf('- name: api'), text.indexOf('- name: db'));
    const apiKeys = api
      .split('\n')
      .filter((l) => /^ {6}[a-zA-Z]+:/.test(l))
      .map((l) => l.trim().split(':')[0]);
    expect(apiKeys).toEqual(['type', 'build', 'port', 'healthCheck', 'env', 'dependsOn']);
  });

  it('never emits anchors or aliases, even when objects are shared in memory', () => {
    const spec = parseOk(fixture('notes-local.yaml'));
    const shared = { path: '/shared' };
    const [web, api] = spec.spec.components;
    if (web?.type !== 'container-service' || api?.type !== 'container-service')
      throw new Error('fixture changed');
    web.healthCheck = shared;
    api.healthCheck = shared;
    const text = specToYaml(spec);
    expect(text).not.toMatch(/[&*]\w|!\w/);
    expect(parseOk(text)).toEqual(spec);
  });

  it('keeps strings that look like other YAML types as strings', () => {
    const text = specToYaml(parseOk(fixture('notes-aws.yaml')));
    const reparsed = parseOk(text);
    expect(reparsed.spec.constraints?.maxHourlyCostUsd).toBe('0.10');
    const db = reparsed.spec.components.find((c) => c.type === 'postgres');
    expect(db?.type === 'postgres' && db.postgres.version).toBe('17');
  });

  it('keeps literal env values exactly, including ones that look like booleans or numbers', () => {
    const base = parseOk(fixture('notes-local.yaml'));
    const api = base.spec.components[1];
    if (api?.type !== 'container-service') throw new Error('fixture changed');
    api.env = {
      FLAG: { value: 'true' },
      COUNT: { value: '007' },
      EMPTY: { value: '' },
      NULLISH: { value: 'null' },
    };
    expect(parseOk(specToYaml(base))).toEqual(base);
  });

  it('omits optional fields that are not set', () => {
    const text = specToYaml(
      parseOk(
        fixture('invalid-unknown-field.yaml').replace(
          '      port: 80\n      privileged: true\n',
          '      port: 8080\n',
        ),
      ),
    );
    expect(text).not.toMatch(/undefined|null/);
    expect(text).not.toContain('region');
    expect(text).not.toContain('description');
  });
});
