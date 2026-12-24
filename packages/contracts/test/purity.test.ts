/// <reference types="vite/client" />
import { describe, expect, it } from 'vitest';
import pkg from '../package.json' with { type: 'json' };

// Reads the package sources as text (no Node APIs, so this package's tsconfig can stay `types: []`).
const sources = import.meta.glob<string>('../src/**/*.ts', { query: '?raw', import: 'default', eager: true });

// CF-074: `src/openapi/` is the only place that may import the OpenAPI converter. It is reached through the `./openapi`
// subpath and is never exported from the index, so the browser app does not load it.
const OPENAPI_DIR = '../src/openapi/';
const CONVERTER = '@asteasolutions/zod-to-openapi';
const isOpenApi = (file: string): boolean => file.startsWith(OPENAPI_DIR);

describe('browser safety', () => {
  it('finds the package source files', () => {
    expect(Object.keys(sources).length).toBeGreaterThanOrEqual(10);
  });

  it('imports nothing but zod and relative files, outside src/openapi', () => {
    for (const [file, text] of Object.entries(sources)) {
      if (isOpenApi(file)) continue;
      for (const match of text.matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)) {
        const specifier = match[1] ?? '';
        expect(specifier.startsWith('.') || specifier === 'zod', `${file} imports ${specifier}`).toBe(true);
      }
    }
  });

  it('lets src/openapi import zod, the converter and relative files, and nothing else imports the converter', () => {
    const openapiFiles = Object.keys(sources).filter(isOpenApi);
    expect(openapiFiles.length).toBeGreaterThan(0);
    for (const file of openapiFiles) {
      for (const match of (sources[file] ?? '').matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)) {
        const specifier = match[1] ?? '';
        expect(
          specifier.startsWith('.') || specifier === 'zod' || specifier === CONVERTER,
          `${file} imports ${specifier}`,
        ).toBe(true);
      }
    }
    for (const [file, text] of Object.entries(sources)) {
      if (!isOpenApi(file)) expect(text, file).not.toContain('zod-to-openapi');
    }
  });

  it('keeps the OpenAPI code out of the package index', () => {
    expect(sources['../src/index.ts'] ?? '').not.toMatch(/openapi/);
    expect(pkg.exports).toEqual({ '.': './src/index.ts', './openapi': './src/openapi/components.ts' });
  });

  it('has no node: imports and uses no Node globals', () => {
    for (const [file, text] of Object.entries(sources)) {
      expect(text, file).not.toMatch(/node:/);
      expect(text, file).not.toMatch(/\b(Buffer|require|__dirname|__filename)\b/);
      expect(text, file).not.toMatch(/\bprocess\./);
    }
  });

  it('depends on zod and the OpenAPI converter only', () => {
    expect(Object.keys(pkg.dependencies).sort()).toEqual(['@asteasolutions/zod-to-openapi', 'zod']);
    expect(pkg).not.toHaveProperty('devDependencies');
    expect(pkg).not.toHaveProperty('peerDependencies');
  });
});
