import { parseSpecYaml, specToYaml } from '@cloudforge/spec';
import type { Issue } from '@cloudforge/contracts';
import type { EnvironmentSpecV1 } from '@cloudforge/spec';

/**
 * Keeps literal env values of a base spec away from the model (AI.md section 6). The model sees a placeholder for each
 * one; a value is put back only where the model left the placeholder on the same component and env key.
 *
 * @see docs/specs/AI.md#6-security-rules
 */
export const HIDDEN_VALUE = '__CLOUDFORGE_HIDDEN_VALUE__';

type Originals = Map<string, string>;
const at = (component: string, key: string): string => JSON.stringify([component, key]);

/** Replaces each literal env value of `spec` (in place) with `replace(component, key, value)`. */
function mapLiterals(spec: EnvironmentSpecV1, replace: (c: string, k: string, v: string) => string): void {
  for (const c of spec.spec.components) {
    if (c.type !== 'container-service') continue;
    for (const [key, source] of Object.entries(c.env ?? {})) {
      if ('value' in source) source.value = replace(c.name, key, source.value);
    }
  }
}

/**
 * The base spec as the model may see it: parsed, values hidden and serialized again, so comments are gone. `yaml` is
 * null when the text is not a valid spec; the raw text is never returned.
 */
export function redactBaseSpec(baseSpecYaml: string): { yaml: string | null; originals: Originals } {
  const originals: Originals = new Map();
  const parsed = parseSpecYaml(baseSpecYaml);
  if (!parsed.ok) return { yaml: null, originals };
  mapLiterals(parsed.spec, (component, key, value) => {
    originals.set(at(component, key), value);
    return HIDDEN_VALUE;
  });
  return { yaml: specToYaml(parsed.spec), originals };
}

/** Paths of every string (or key) that still holds the placeholder. */
function hiddenPaths(value: unknown, path: string): string[] {
  if (typeof value === 'string') return value.includes(HIDDEN_VALUE) ? [path] : [];
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, child]) => [
    ...(key.includes(HIDDEN_VALUE) ? [path] : []),
    ...hiddenPaths(child, `${path}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`),
  ]);
}

/** A copy of the model's spec with the hidden values back, and an error issue for each placeholder left over. */
export function restoreHiddenValues(
  spec: EnvironmentSpecV1,
  originals: Originals,
): { spec: EnvironmentSpecV1; issues: Issue[] } {
  const copy = structuredClone(spec);
  // Look for leftovers before restoring, so an original that happens to contain the placeholder is not reported.
  const restorable = new Set<string>();
  copy.spec.components.forEach((c, index) => {
    if (c.type !== 'container-service') return;
    for (const [key, source] of Object.entries(c.env ?? {})) {
      if ('value' in source && source.value === HIDDEN_VALUE && originals.has(at(c.name, key))) {
        restorable.add(`/spec/spec/components/${String(index)}/env/${key}/value`);
      }
    }
  });
  const issues: Issue[] = hiddenPaths(copy, '/spec')
    .filter((path) => !restorable.has(path))
    .map((path) => ({
      path,
      code: 'ai.hidden_value_unresolved',
      message: 'A hidden value was moved, so it cannot be restored. Enter the value in the spec.',
      severity: 'error',
    }));
  mapLiterals(copy, (component, key, value) =>
    value === HIDDEN_VALUE ? (originals.get(at(component, key)) ?? value) : value,
  );
  return { spec: copy, issues };
}
