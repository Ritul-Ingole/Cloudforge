/// <reference types="vite/client" />
import { describe, expect, it } from 'vitest';
import pkg from '../package.json' with { type: 'json' };

// Reads the package sources as text (no Node APIs, so this package's tsconfig can stay `types: []`).
const sources = import.meta.glob<string>('../src/**/*.ts', { query: '?raw', import: 'default', eager: true });

describe('browser safety', () => {
  it('finds the package source files', () => {
    expect(Object.keys(sources).length).toBeGreaterThanOrEqual(10);
  });

  it('imports nothing but zod and relative files', () => {
    for (const [file, text] of Object.entries(sources)) {
      for (const match of text.matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)) {
        const specifier = match[1] ?? '';
        expect(specifier.startsWith('.') || specifier === 'zod', `${file} imports ${specifier}`).toBe(true);
      }
    }
  });

  it('has no node: imports and uses no Node globals', () => {
    for (const [file, text] of Object.entries(sources)) {
      expect(text, file).not.toMatch(/node:/);
      expect(text, file).not.toMatch(/\b(Buffer|require|__dirname|__filename)\b/);
      expect(text, file).not.toMatch(/\bprocess\./);
    }
  });

  it('depends on zod only', () => {
    expect(Object.keys(pkg.dependencies)).toEqual(['zod']);
    expect(pkg).not.toHaveProperty('devDependencies');
    expect(pkg).not.toHaveProperty('peerDependencies');
  });
});
