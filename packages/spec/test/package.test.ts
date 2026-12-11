/// <reference types="vite/client" />
import { describe, expect, it } from 'vitest';
import pkg from '../package.json' with { type: 'json' };
import { buildSchemas } from '../scripts/gen-json-schema.js';

const sources = import.meta.glob<string>('../src/**/*.ts', { query: '?raw', import: 'default', eager: true });
const committed = import.meta.glob<string>('../schema/*.json', {
  query: '?raw',
  import: 'default',
  eager: true,
});

describe('JSON Schemas', () => {
  it('commits exactly the two generated files', () => {
    expect(Object.keys(committed).map((f) => f.split('/').pop())).toEqual([
      'application-manifest.v1.schema.json',
      'environment-spec.v1.schema.json',
    ]);
  });

  it.each(Object.entries(buildSchemas()))('%s is up to date with the Zod schema', (file, schema) => {
    const entry = Object.entries(committed).find(([path]) => path.endsWith(`/${file}`));
    expect(entry, `${file} must be committed (run pnpm --filter @cloudforge/spec build)`).toBeDefined();
    expect(JSON.parse(entry?.[1] ?? 'null')).toEqual(schema);
  });

  it('describes strict objects for both documents', () => {
    const { 'environment-spec.v1.schema.json': env, 'application-manifest.v1.schema.json': manifest } =
      buildSchemas() as Record<
        string,
        {
          additionalProperties?: boolean;
          required?: string[];
          title?: string;
          properties?: Record<string, unknown>;
        }
      >;
    expect(env?.additionalProperties).toBe(false);
    expect(env?.required).toEqual(['apiVersion', 'kind', 'metadata', 'spec']);
    expect(env?.title).toBe('CloudForge EnvironmentSpec v1');
    expect(manifest?.additionalProperties).toBe(false);
    expect(manifest?.required).toEqual(['apiVersion', 'kind', 'metadata', 'components']);
    expect(Object.keys(manifest?.properties ?? {})).not.toContain('spec');
  });
});

describe('browser safety and dependencies', () => {
  it('finds the package sources', () => {
    expect(Object.keys(sources).length).toBeGreaterThanOrEqual(7);
  });

  it('imports only zod, yaml and relative files', () => {
    for (const [file, text] of Object.entries(sources)) {
      for (const match of text.matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)) {
        const specifier = match[1] ?? '';
        expect(
          specifier.startsWith('.') || specifier === 'zod' || specifier === 'yaml',
          `${file} imports ${specifier}`,
        ).toBe(true);
      }
    }
  });

  it('has no node: imports and uses no Node globals in src', () => {
    for (const [file, text] of Object.entries(sources)) {
      expect(text, file).not.toMatch(/node:/);
      expect(text, file).not.toMatch(/\b(Buffer|require|__dirname|__filename)\b/);
      expect(text, file).not.toMatch(/\bprocess\./);
    }
  });

  it('depends only on zod and yaml, with exact versions', () => {
    expect(pkg.dependencies).toEqual({ yaml: '2.9.1', zod: '4.6.7' });
    expect(pkg).not.toHaveProperty('devDependencies');
  });

  it('exposes build, typecheck and test scripts', () => {
    expect(pkg.scripts.build).toBe('tsx scripts/gen-json-schema.ts');
    expect(Object.keys(pkg.scripts).sort()).toEqual(['build', 'test', 'typecheck']);
  });
});
