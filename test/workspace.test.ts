import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(import.meta.dirname, '..');

function readRoot(file: string): string {
  return readFileSync(path.join(root, file), 'utf8');
}

interface RootPackageJson {
  packageManager?: string;
  engines?: { node?: string };
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const pkg = JSON.parse(readRoot('package.json')) as RootPackageJson;

describe('workspace invariants', () => {
  it('pins pnpm through the packageManager field', () => {
    expect(pkg.packageManager).toBe('pnpm@10.34.9');
  });

  it('keeps the .nvmrc major equal to the major allowed by engines.node', () => {
    const nvmMajor = /^(\d+)\.\d+\.\d+$/.exec(readRoot('.nvmrc').trim())?.[1];
    const upperBound = /<\s*(\d+)/.exec(pkg.engines?.node ?? '')?.[1];
    expect(nvmMajor).toBeDefined();
    expect(upperBound).toBeDefined();
    expect(Number(nvmMajor)).toBe(Number(upperBound) - 1);
  });

  it('uses exact versions for every root dependency', () => {
    const all = { ...pkg.dependencies, ...pkg.devDependencies };
    expect(Object.keys(all).length).toBeGreaterThan(0);
    for (const [name, version] of Object.entries(all)) {
      // Root scripts import workspace packages by name (MODULES section 5.5), linked as workspace:*.
      if (name.startsWith('@cloudforge/')) {
        expect(version, `${name} must be linked as workspace:*`).toBe('workspace:*');
      } else {
        expect(version, `${name} must be pinned to an exact version`).toMatch(/^\d+\.\d+\.\d+$/);
      }
    }
  });

  it('declares exactly apps/* and packages/* as workspace packages', () => {
    const lines = readRoot('pnpm-workspace.yaml').split('\n');
    const start = lines.findIndex((line) => line.trim() === 'packages:');
    expect(start).toBeGreaterThanOrEqual(0);
    const globs: string[] = [];
    for (const line of lines.slice(start + 1)) {
      const match = /^\s+-\s+["']?([^"']+)["']?\s*$/.exec(line);
      if (!match?.[1]) break;
      globs.push(match[1]);
    }
    expect(globs).toEqual(['apps/*', 'packages/*']);
  });

  it('ignores secrets, handoff data and Terraform state in .gitignore', () => {
    const entries = readRoot('.gitignore')
      .split('\n')
      .map((line) => line.trim());
    expect(entries).toContain('.env');
    expect(entries).toContain('.cloudforge/');
    expect(entries).toContain('*.tfstate');
  });
});
