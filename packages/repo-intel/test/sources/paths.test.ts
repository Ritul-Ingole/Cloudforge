import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isAllowlistedForAnalysis, safeJoin } from '../../src/index.js';

describe('safeJoin', () => {
  const root = path.resolve('/tmp/cf-root');

  it.each([
    ['a/../..', null],
    ['..', null],
    ['../x', null],
    ['a/../../x', null],
    ['/etc/passwd', null],
    ['a\\b', null],
    ['..\\x', null],
    ['a\0b', null],
    ['a/b', path.join(root, 'a', 'b')],
    ['a/../b', path.join(root, 'b')],
    ['.', root],
    ['', root],
  ])('safeJoin(root, %j) -> %j', (rel, out) => {
    expect(safeJoin(root, rel)).toBe(out);
  });
});

describe('isAllowlistedForAnalysis', () => {
  it.each([
    'cloudforge.yaml',
    'cloudforge.yml',
    'compose.yaml',
    'compose.yml',
    'docker-compose.yaml',
    'docker-compose.yml',
    'package.json',
    'Dockerfile',
    'api/Dockerfile',
    'a/b/c/d/Dockerfile',
  ])('allows %s', (p) => {
    expect(isAllowlistedForAnalysis(p)).toBe(true);
  });

  it.each([
    'README.md',
    'api/package.json',
    'api/cloudforge.yaml',
    'a/b/c/d/e/Dockerfile',
    'dockerfile',
    'Package.json',
    'Cloudforge.yaml',
    'Dockerfile.dev',
    'db/seed.sql',
    '../Dockerfile',
    '/Dockerfile',
    'a//Dockerfile',
    '',
  ])('rejects %j', (p) => {
    expect(isAllowlistedForAnalysis(p)).toBe(false);
  });
});
