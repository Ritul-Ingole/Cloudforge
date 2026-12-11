import type { z } from 'zod';
import { pointer } from './paths.js';

/** A validation problem or warning with a stable `spec.*` code and a JSON Pointer path. */
export type Issue = {
  path?: string;
  code: string;
  message: string;
  severity: 'error' | 'warning';
  meta?: Record<string, unknown>;
};

type ZodIssue = z.core.$ZodIssue;
type Segments = readonly (string | number)[];

const NAME_PATH = /^\/(?:metadata\/name|(?:spec\/)?components\/\d+\/name)$/;
const VERSION_PATH = /^\/(?:apiVersion|kind)$/;
// Order matches the three branches of the env value union in schema.ts.
const ENV_VALUE_KEYS = ['value', 'secretRef', 'fromComponent'] as const;

function valueAt(root: unknown, path: Segments): unknown {
  let current = root;
  for (const segment of path) {
    if (typeof current !== 'object' || current === null) return undefined;
    current = (current as Record<string | number, unknown>)[segment];
  }
  return current;
}

function make(path: Segments, code: string, message: string): Issue {
  const p = pointer(path);
  return { ...(p === '' ? {} : { path: p }), code, message, severity: 'error' };
}

function mapIssue(issue: ZodIssue, base: Segments, raw: unknown, out: Issue[]): void {
  const path = [...base, ...issue.path.filter((s): s is string | number => typeof s !== 'symbol')];
  const ptr = pointer(path);

  switch (issue.code) {
    case 'unrecognized_keys':
      for (const key of issue.keys)
        out.push(make([...path, key], 'spec.unknown_field', `Unknown field "${key}".`));
      return;
    case 'invalid_type':
      if (valueAt(raw, path) === undefined) out.push(make(path, 'spec.required', 'This field is required.'));
      else if (issue.expected === 'int')
        out.push(make(path, 'spec.invalid_value', 'Must be a whole number.'));
      else out.push(make(path, 'spec.invalid_type', `Expected ${issue.expected}.`));
      return;
    case 'invalid_union': {
      // A discriminated union reports no sub-errors; the env value union reports one list per branch.
      if (issue.errors.length === 0) {
        const missing = valueAt(raw, path) === undefined;
        out.push(
          make(
            path,
            missing ? 'spec.required' : 'spec.invalid_value',
            missing ? 'This field is required.' : issue.message,
          ),
        );
        return;
      }
      // The only plain union in the schema is the env value form: report the branch the user aimed for.
      const input = valueAt(raw, path);
      const present =
        typeof input === 'object' && input !== null
          ? ENV_VALUE_KEYS.filter((k) => Object.prototype.hasOwnProperty.call(input, k))
          : [];
      const branch =
        present.length === 1
          ? issue.errors[ENV_VALUE_KEYS.indexOf(present[0] as (typeof ENV_VALUE_KEYS)[number])]
          : undefined;
      if (branch) {
        for (const sub of branch) mapIssue(sub, path, raw, out);
      } else if (typeof input === 'object' && input !== null) {
        out.push(
          make(path, 'spec.invalid_value', 'Exactly one of value, secretRef or fromComponent is required.'),
        );
      } else {
        out.push(make(path, 'spec.invalid_type', 'Expected object.'));
      }
      return;
    }
    case 'custom': {
      const params = issue.params as { specCode?: unknown } | undefined;
      const code = typeof params?.specCode === 'string' ? params.specCode : 'spec.invalid_value';
      out.push(make(path, code, issue.message));
      return;
    }
    case 'invalid_key':
      out.push(make(path, 'spec.invalid_value', 'Invalid name.'));
      return;
    default: {
      if (issue.code === 'invalid_value' && valueAt(raw, path) === undefined) {
        // A missing enum or literal field is reported as missing, not as a wrong value.
        out.push(make(path, 'spec.required', 'This field is required.'));
      } else if (VERSION_PATH.test(ptr) && issue.code === 'invalid_value') {
        out.push(make(path, 'spec.unsupported_version', 'Unsupported apiVersion or kind.'));
      } else if (NAME_PATH.test(ptr) && issue.code === 'invalid_format') {
        out.push(make(path, 'spec.invalid_name', 'Must be a lowercase DNS label.'));
      } else {
        out.push(make(path, 'spec.invalid_value', issue.message));
      }
    }
  }
}

/** Orders issues by path, then code, then message, and drops exact duplicates. */
export function sortIssues(issues: Issue[]): Issue[] {
  const key = (i: Issue) => `${i.path ?? ''}\u0000${i.code}\u0000${i.message}`;
  const unique = new Map(issues.map((i) => [key(i), i]));
  return [...unique.values()].sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
}

/** Maps Zod issues to stable, sorted spec issues. `raw` is the parsed value, used to tell missing from wrong. */
export function mapZodIssues(error: z.ZodError, raw: unknown): Issue[] {
  const out: Issue[] = [];
  for (const issue of error.issues) mapIssue(issue, [], raw, out);
  return sortIssues(out);
}

const SECRET_KEY = /(SECRET|TOKEN|PASSWORD|PRIVATE_KEY|API_KEY)/;

/** Warns about literal values that look like secrets (`spec.secret_literal_suspected`). */
export function secretLiteralWarnings(
  envs: readonly (Record<string, unknown> | undefined)[],
  base: Segments,
): Issue[] {
  const warnings: Issue[] = [];
  envs.forEach((env, index) => {
    for (const [key, source] of Object.entries(env ?? {})) {
      const value = (source as { value?: unknown }).value;
      if (SECRET_KEY.test(key) && typeof value === 'string' && value !== '') {
        warnings.push({
          path: pointer([...base, index, 'env', key]),
          code: 'spec.secret_literal_suspected',
          message: `"${key}" looks like a secret; use secretRef instead of a literal value.`,
          severity: 'warning',
        });
      }
    }
  });
  return sortIssues(warnings);
}
