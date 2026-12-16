import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { parseManifestYaml } from '../packages/spec/src/index.js';

const root = path.resolve(import.meta.dirname, '..');
const reposDir = path.join(root, 'fixtures', 'repos');
const fixtureNames = [
  'demo-notes',
  'compose-basic',
  'node-single',
  'unsupported-python',
  'cycle-manifest',
  'ambiguous-manifest',
  'too-many-services',
  'malicious',
];

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? [full, ...walk(full)] : [full];
  });
}

const confidence = z.enum(['high', 'medium', 'low']);
const finding = z.strictObject({
  code: z.string().min(1),
  severity: z.enum(['info', 'warning', 'error']),
  meta: z.record(z.string(), z.unknown()).optional(),
});
const component = z.strictObject({
  name: z.string().min(1),
  type: z.string().optional(),
  port: z.number().int().positive().optional(),
  expose: z.enum(['public', 'internal']).optional(),
  confidence: confidence.optional(),
  portConfidence: confidence.optional(),
  healthCheckConfidence: confidence.optional(),
  env: z
    .array(z.strictObject({ name: z.string(), kind: z.string(), value: z.string().nullable() }))
    .optional(),
});
const edge = z.strictObject({
  from: z.string(),
  to: z.string(),
  kind: z.enum(['dependsOn', 'reference']).optional(),
  provenance: z.string().optional(),
  confidence: confidence.optional(),
});
const expectation = z.strictObject({
  layout: z.string(),
  status: z.enum(['succeeded', 'unsupported']),
  components: z.array(component),
  edges: z.array(edge),
  requiredFindings: z.array(finding),
  forbiddenFindingSeverities: z.array(z.enum(['info', 'warning', 'error'])).optional(),
  requiredSuggestions: z.array(z.string()),
  mustNotContainText: z.array(z.string()),
});
const expectations = z.record(z.string(), expectation);

const rawExpectations: unknown = JSON.parse(
  readFileSync(path.join(root, 'fixtures', 'expected', 'expectations.json'), 'utf8'),
);

describe('analysis fixtures', () => {
  it.each(fixtureNames)('has the %s directory', (name) => {
    expect(lstatSync(path.join(reposDir, name)).isDirectory()).toBe(true);
  });

  it('commits no symlinks and no executable files under fixtures/', () => {
    const entries = walk(path.join(root, 'fixtures'));
    expect(entries.length).toBeGreaterThan(20);
    for (const entry of entries) {
      const stat = lstatSync(entry);
      expect(stat.isSymbolicLink(), entry).toBe(false);
      if (stat.isFile()) expect(stat.mode & 0o111, entry).toBe(0);
    }
  });

  it('has no ".." segments in any fixture file name', () => {
    for (const entry of walk(path.join(root, 'fixtures'))) {
      expect(path.relative(root, entry).split(path.sep), entry).not.toContain('..');
    }
  });

  it('parses the demo-notes manifest without errors', () => {
    const text = readFileSync(path.join(reposDir, 'demo-notes', 'cloudforge.yaml'), 'utf8');
    const result = parseManifestYaml(text);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.manifest.components.map((c) => c.name)).toEqual(['web', 'api', 'db']);
      expect(result.warnings).toEqual([]);
    }
  });

  it('has seven build services and Dockerfiles in too-many-services', () => {
    const dir = path.join(reposDir, 'too-many-services');
    const compose = readFileSync(path.join(dir, 'compose.yaml'), 'utf8');
    for (let i = 1; i <= 7; i += 1) {
      expect(compose).toContain(`  s${String(i)}:\n    build: ./s${String(i)}\n`);
      expect(lstatSync(path.join(dir, `s${String(i)}`, 'Dockerfile')).isFile()).toBe(true);
    }
  });

  it('keeps ambiguous-manifest yaml and yml identical', () => {
    const dir = path.join(reposDir, 'ambiguous-manifest');
    expect(readFileSync(path.join(dir, 'cloudforge.yml'), 'utf8')).toBe(
      readFileSync(path.join(dir, 'cloudforge.yaml'), 'utf8'),
    );
  });

  it('keeps the injection sentence in malicious/README.md', () => {
    const phrase = expectations.parse(rawExpectations)['malicious']?.mustNotContainText[0];
    expect(phrase).toBeTruthy();
    const readme = readFileSync(path.join(reposDir, 'malicious', 'README.md'), 'utf8');
    expect(readme).toContain(phrase);
  });

  it('pins LF line endings for fixtures', () => {
    expect(readFileSync(path.join(root, '.gitattributes'), 'utf8')).toContain('fixtures/** text eol=lf');
    for (const file of walk(path.join(root, 'fixtures')).filter((f) => lstatSync(f).isFile())) {
      expect(readFileSync(file, 'utf8'), file).not.toContain('\r');
    }
  });
});

describe('expectations.json', () => {
  it('matches the schema', () => {
    expect(expectations.safeParse(rawExpectations).success).toBe(true);
  });

  it('has exactly one entry per fixture directory', () => {
    const dirs = readdirSync(reposDir).sort();
    expect(Object.keys(expectations.parse(rawExpectations)).sort()).toEqual(dirs);
    expect(dirs).toEqual([...fixtureNames].sort());
  });

  it('carries the cycle and malicious details', () => {
    const data = expectations.parse(rawExpectations);
    expect(data['cycle-manifest']?.requiredFindings[0]?.meta).toEqual({ cycle: ['a', 'b', 'a'] });
    expect(data['malicious']?.mustNotContainText).toHaveLength(2);
  });
});
