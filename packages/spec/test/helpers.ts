/// <reference types="vite/client" />
import { parse, stringify } from 'yaml';
import { parseSpecYaml } from '../src/index.js';

const fixtureFiles = import.meta.glob<string>('../../../fixtures/specs/*.yaml', {
  query: '?raw',
  import: 'default',
  eager: true,
});

export function fixtureNames(): string[] {
  return Object.keys(fixtureFiles)
    .map((file) => file.split('/').pop() ?? file)
    .sort();
}

export function fixture(name: string): string {
  const entry = Object.entries(fixtureFiles).find(([file]) => file.endsWith(`/${name}`));
  if (!entry) throw new Error(`fixture not found: ${name}`);
  return entry[1];
}

/** The `notes-local` fixture as a plain object (components: web, api, db). */
export function baseSpec(): Record<string, unknown> {
  return parse(fixture('notes-local.yaml')) as Record<string, unknown>;
}

export type Segment = string | number;

/** YAML text of the base spec with the value at `path` replaced (or removed when `value` is undefined). */
export function edit(path: Segment[], value: unknown, base: unknown = baseSpec()): string {
  const root = structuredClone(base) as Record<Segment, unknown>;
  let current = root;
  for (const segment of path.slice(0, -1)) {
    if (current[segment] === undefined) {
      if (value === undefined) return stringify(root, { lineWidth: 0 });
      current[segment] = {};
    }
    current = current[segment] as Record<Segment, unknown>;
  }
  const last = path[path.length - 1] as Segment;
  if (value === undefined) Reflect.deleteProperty(current, last);
  else current[last] = value;
  return stringify(root, { lineWidth: 0 });
}

/** `[path, code]` pairs for a spec that must be invalid. */
export function issuesOf(text: string): [string | undefined, string][] {
  const result = parseSpecYaml(text);
  if (result.ok) throw new Error('expected the spec to be invalid');
  return result.issues.map((issue) => [issue.path, issue.code]);
}

export const API = ['spec', 'components', 1] as const;
export const DB = ['spec', 'components', 2] as const;
export const pointerOf = (path: readonly Segment[]) => path.map((s) => `/${String(s)}`).join('');
