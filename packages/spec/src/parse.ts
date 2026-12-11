import { LineCounter, isAlias, isCollection, parseAllDocuments, visit } from 'yaml';
import type { DocumentOptions, ParseOptions, SchemaOptions } from 'yaml';
import type { z } from 'zod';
import { mapZodIssues, secretLiteralWarnings, sortIssues } from './issues.js';
import type { Issue } from './issues.js';
import { ApplicationManifestV1Schema, EnvironmentSpecV1Schema } from './schema.js';
import type { ApplicationManifestV1, EnvironmentSpecV1 } from './schema.js';

const MAX_BYTES = 65_536;
const MAX_DEPTH = 20;

// Security-relevant limits: no merge keys, no custom tags, unique keys, strict mode. Aliases are rejected
// by the AST walk below, and `maxAliasCount: 0` in toJS() is a second line of defense.
const YAML_OPTIONS: ParseOptions & DocumentOptions & SchemaOptions = {
  schema: 'core',
  merge: false,
  uniqueKeys: true,
  customTags: [],
  prettyErrors: true,
  strict: true,
};

type Loaded = { ok: true; value: unknown } | { ok: false; issues: Issue[] };

const error = (code: string, message: string, meta?: Record<string, unknown>): Issue => ({
  code,
  message,
  severity: 'error',
  ...(meta ? { meta } : {}),
});

/**
 * Safely turns YAML text into a plain value: size limit first, then exactly one document, no
 * anchors, aliases or tags, unique keys, bounded nesting. Messages never repeat document content.
 */
function loadYaml(text: string): Loaded {
  if (new TextEncoder().encode(text).length > MAX_BYTES) {
    return { ok: false, issues: [error('spec.too_large', 'The document is larger than 64 KiB.')] };
  }
  const lineCounter = new LineCounter();
  const docs = parseAllDocuments(text, { ...YAML_OPTIONS, lineCounter });
  const doc = docs[0];
  if (docs.length !== 1 || !doc) {
    return { ok: false, issues: [error('spec.yaml_syntax', 'Expected exactly one YAML document.')] };
  }

  if (doc.errors.length > 0) {
    const issues = doc.errors.map((e) => {
      const position = e.linePos?.[0];
      const meta = position ? { line: position.line, column: position.col } : undefined;
      return e.code === 'DUPLICATE_KEY'
        ? error('spec.duplicate_key', 'Duplicate mapping key.', meta)
        : error('spec.yaml_syntax', `YAML syntax error (${e.code}).`, meta);
    });
    return { ok: false, issues: sortIssues(issues) };
  }

  const found: Issue[] = [];
  const at = (offset: number | undefined) => {
    const position = offset === undefined ? undefined : lineCounter.linePos(offset);
    return position ? { line: position.line, column: position.col } : undefined;
  };
  visit(doc, {
    Node(_key, node, path) {
      const position = at(node.range?.[0]);
      if (isAlias(node) || node.anchor !== undefined || node.tag !== undefined) {
        found.push(
          error('spec.yaml_alias_forbidden', 'Anchors, aliases and tags are not allowed.', position),
        );
      }
      if (isCollection(node) && path.filter(isCollection).length + 1 > MAX_DEPTH) {
        found.push(
          error('spec.invalid_value', `Nesting is deeper than ${String(MAX_DEPTH)} levels.`, position),
        );
        return visit.BREAK;
      }
      return undefined;
    },
  });
  if (found.length > 0) return { ok: false, issues: sortIssues(found) };

  return { ok: true, value: doc.toJS({ maxAliasCount: 0 }) as unknown };
}

type Parsed<T> = { ok: true; value: T; warnings: Issue[] } | { ok: false; issues: Issue[] };

function parseWith<S extends z.ZodType>(
  schema: S,
  text: string,
  warn: (value: z.infer<S>) => Issue[],
): Parsed<z.infer<S>> {
  const loaded = loadYaml(text);
  if (!loaded.ok) return loaded;
  const result = schema.safeParse(loaded.value);
  if (!result.success) return { ok: false, issues: mapZodIssues(result.error, loaded.value) };
  return { ok: true, value: result.data, warnings: warn(result.data) };
}

/**
 * Parses and validates an `EnvironmentSpec` v1 document. Invalid input yields sorted issues; warnings
 * do not make a spec invalid.
 *
 * @see docs/specs/ENV_SPEC.md#4-parsing-rules-parsespecyaml-parsemanifestyaml
 */
export function parseSpecYaml(
  text: string,
): { ok: true; spec: EnvironmentSpecV1; warnings: Issue[] } | { ok: false; issues: Issue[] } {
  const parsed = parseWith(EnvironmentSpecV1Schema, text, (spec) =>
    secretLiteralWarnings(
      spec.spec.components.map((c) => (c.type === 'container-service' ? c.env : undefined)),
      ['spec', 'components'],
    ),
  );
  return parsed.ok ? { ok: true, spec: parsed.value, warnings: parsed.warnings } : parsed;
}

/** Parses and validates an `ApplicationManifest` v1 document (`cloudforge.yaml`). */
export function parseManifestYaml(
  text: string,
): { ok: true; manifest: ApplicationManifestV1; warnings: Issue[] } | { ok: false; issues: Issue[] } {
  const parsed = parseWith(ApplicationManifestV1Schema, text, (manifest) =>
    secretLiteralWarnings(
      manifest.components.map((c) => (c.type === 'container-service' ? c.env : undefined)),
      ['components'],
    ),
  );
  return parsed.ok ? { ok: true, manifest: parsed.value, warnings: parsed.warnings } : parsed;
}
