import { LineCounter, isAlias, isMap, isScalar, isSeq, parseDocument, visit } from 'yaml';
import type { Document, DocumentOptions, ParseOptions, SchemaOptions } from 'yaml';

/** Same limit and wording as the server (`packages/spec/src/parse.ts`). */
export const MAX_SPEC_BYTES = 65_536;
export const TOO_LARGE_MESSAGE = 'The document is larger than 64 KiB.';

/**
 * The parser options of `packages/spec/src/parse.ts`: core schema, no merge keys, no custom tags,
 * unique keys. Tags and aliases are never evaluated: a document that has any is refused below, the
 * same way the server refuses it. `keepSourceTokens` keeps the CST so positions stay exact.
 */
const YAML_OPTIONS: ParseOptions & DocumentOptions & SchemaOptions = {
  schema: 'core',
  merge: false,
  uniqueKeys: true,
  customTags: [],
  strict: true,
  prettyErrors: true,
  keepSourceTokens: true,
};

export type Position = { line: number; column: number };

export type SafeParse =
  | { ok: true; doc: Document.Parsed; lineCounter: LineCounter }
  | { ok: false; reason: 'too_large' | 'syntax' | 'unsafe'; message: string; position: Position | null };

export function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

let cached: { text: string; result: SafeParse } | null = null;

/** Parses with the safe options. The last result is cached, because every issue of one text asks for it. */
export function parseSafe(text: string): SafeParse {
  if (cached?.text === text) return cached.result;
  const result = parseUncached(text);
  cached = { text, result };
  return result;
}

function parseUncached(text: string): SafeParse {
  if (utf8Length(text) > MAX_SPEC_BYTES) {
    return { ok: false, reason: 'too_large', message: TOO_LARGE_MESSAGE, position: null };
  }
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { ...YAML_OPTIONS, lineCounter });
  const first = doc.errors[0];
  if (first) {
    const at = first.linePos?.[0];
    return {
      ok: false,
      reason: 'syntax',
      message: `YAML syntax error (${first.code}).`,
      position: at ? { line: at.line, column: at.col } : null,
    };
  }
  let unsafe: Position | null | undefined;
  const mark = (offset: number | undefined) => {
    if (unsafe !== undefined) return;
    const at = offset === undefined ? undefined : lineCounter.linePos(offset);
    unsafe = at ? { line: at.line, column: at.col } : null;
  };
  visit(doc, {
    Node(_key, node) {
      if (isAlias(node) || node.anchor !== undefined || node.tag !== undefined) mark(node.range?.[0]);
    },
    Pair(_key, pair) {
      if (isScalar(pair.key) && pair.key.value === '<<') mark(pair.key.range?.[0]);
    },
  });
  if (unsafe !== undefined) {
    return {
      ok: false,
      reason: 'unsafe',
      message: 'Anchors, aliases, tags and merge keys are not allowed.',
      position: unsafe,
    };
  }
  return { ok: true, doc, lineCounter };
}

/** JSON Pointer segments, with `~1` and `~0` unescaped (in this order, RFC 6901). */
function segmentsOf(pointer: string): string[] {
  if (pointer === '' || pointer === '/') return [];
  return pointer
    .replace(/^\//, '')
    .split('/')
    .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The offset of the first `- name: <component>` line (compile issues carry only the component name). */
function componentOffset(text: string, component: string): number | null {
  const pattern = new RegExp(
    `^([ \\t]*)-[ \\t]+name:[ \\t]*(?:"${escapeRegExp(component)}"|'${escapeRegExp(component)}'|${escapeRegExp(component)})[ \\t]*(?:#.*)?$`,
    'm',
  );
  const match = pattern.exec(text);
  return match ? match.index + (match[1]?.length ?? 0) : null;
}

/**
 * The UTF-16 offset (what CodeMirror uses) a pointer points at, or null when the text is refused
 * (syntax error, tags, anchors, aliases, merge keys, over 64 KiB). A pointer to something that does
 * not exist (a missing required field, an index out of range) resolves to the nearest parent.
 */
export function pointerToOffset(
  yamlText: string,
  pointer: string | undefined,
  meta?: { component?: unknown },
): number | null {
  const parsed = parseSafe(yamlText);
  if (!parsed.ok) return null;
  if (typeof meta?.component === 'string') {
    const found = componentOffset(yamlText, meta.component);
    if (found !== null) return found;
  }
  let node: unknown = parsed.doc.contents;
  let at = isScalar(node) || isMap(node) || isSeq(node) ? (node.range?.[0] ?? 0) : 0;
  for (const segment of segmentsOf(pointer ?? '')) {
    if (isMap(node)) {
      const pair = node.items.find((p) => isScalar(p.key) && String(p.key.value) === segment);
      if (!pair) break;
      at = isScalar(pair.key) ? (pair.key.range?.[0] ?? at) : at;
      node = pair.value;
    } else if (isSeq(node)) {
      const item: unknown = /^(?:0|[1-9]\d*)$/.test(segment) ? node.items[Number(segment)] : undefined;
      if (item === undefined) break;
      node = item;
      if (isScalar(item) || isMap(item) || isSeq(item)) at = item.range?.[0] ?? at;
    } else {
      break;
    }
  }
  return at;
}

/**
 * 1-based line and column of a pointer. Spec issue pointers index the YAML as written; compile
 * issues resolve through `meta.component` (the first `- name: <component>`).
 */
export function pointerToPosition(
  yamlText: string,
  pointer: string,
  meta?: { component?: string },
): Position | null {
  const offset = pointerToOffset(yamlText, pointer, meta);
  const parsed = parseSafe(yamlText);
  if (offset === null || !parsed.ok) return null;
  const at = parsed.lineCounter.linePos(offset);
  return { line: at.line, column: at.col };
}

/** Offset of a 1-based line and column, clamped to the text. */
export function positionToOffset(text: string, line: number, column: number): number {
  let offset = 0;
  for (let current = 1; current < line; current += 1) {
    const next = text.indexOf('\n', offset);
    if (next === -1) return text.length;
    offset = next + 1;
  }
  return Math.min(offset + Math.max(column - 1, 0), text.length);
}

export type IssueLike = {
  path?: string | undefined;
  code: string;
  message: string;
  severity: 'error' | 'warning';
  meta?: Record<string, unknown> | undefined;
};

/** Where an issue sits in the text: parser positions first, then the component name, then the pointer. */
export function locateIssue(
  text: string,
  issue: IssueLike,
): { offset: number; line: number; column: number } {
  const line = issue.meta?.line;
  const column = issue.meta?.column;
  let offset: number | null =
    typeof line === 'number' && typeof column === 'number' ? positionToOffset(text, line, column) : null;
  offset ??= pointerToOffset(text, issue.path, issue.meta);
  const clamped = Math.min(Math.max(offset ?? 0, 0), text.length);
  const before = text.slice(0, clamped);
  const lines = before.split('\n');
  return { offset: clamped, line: lines.length, column: (lines[lines.length - 1]?.length ?? 0) + 1 };
}

// ---------------------------------------------------------------------------------------------
// Form values and patches (S-09 "Form" tab)

export type FormComponent = {
  name: string;
  type: string;
  port: number | null;
  expose: string | null;
  size: string | null;
  healthPath: string | null;
};

export type SpecFormValues = {
  ttlHours: number | null;
  planningProfile: string | null;
  maxHourlyCostUsd: string | null;
  maxTotalCostUsd: string | null;
  components: FormComponent[];
};

export type ComponentFormPatch = {
  port?: number | null;
  expose?: string | null;
  size?: string | null;
  healthPath?: string | null;
};

/** `null` (or an empty string) removes the key. Components are addressed by name. */
export type SpecFormPatch = {
  ttlHours?: number | null;
  planningProfile?: string | null;
  maxHourlyCostUsd?: string | null;
  maxTotalCostUsd?: string | null;
  components?: Record<string, ComponentFormPatch>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const asNumber = (value: unknown): number | null => (typeof value === 'number' ? value : null);
const asString = (value: unknown): string | null =>
  typeof value === 'string' ? value : typeof value === 'number' ? String(value) : null;

/** Values for the form, or the reason the form cannot be used (syntax error, tags, anchors, too large). */
export function readFormValues(
  yamlText: string,
): { ok: true; values: SpecFormValues } | { ok: false; message: string } {
  const parsed = parseSafe(yamlText);
  if (!parsed.ok) {
    const where = parsed.position
      ? ` at line ${String(parsed.position.line)}, column ${String(parsed.position.column)}`
      : '';
    return {
      ok: false,
      message: `${parsed.message.replace(/\.$/, '')}${where}. Fix the YAML to use the form.`,
    };
  }
  const root: unknown = parsed.doc.toJS({ maxAliasCount: 0 });
  if (!isRecord(root))
    return { ok: false, message: 'The document is not a mapping. Fix the YAML to use the form.' };
  const spec = isRecord(root.spec) ? root.spec : {};
  const ttl = isRecord(spec.ttl) ? spec.ttl : {};
  const constraints = isRecord(spec.constraints) ? spec.constraints : {};
  const list = Array.isArray(spec.components) ? (spec.components as unknown[]) : [];
  const components: FormComponent[] = [];
  for (const item of list) {
    if (!isRecord(item) || typeof item.name !== 'string') continue;
    const health = isRecord(item.healthCheck) ? item.healthCheck : {};
    components.push({
      name: item.name,
      type: typeof item.type === 'string' ? item.type : '',
      port: asNumber(item.port),
      expose: asString(item.expose),
      size: asString(item.size),
      healthPath: asString(health.path),
    });
  }
  return {
    ok: true,
    values: {
      ttlHours: asNumber(ttl.hours),
      planningProfile: asString(spec.planningProfile),
      maxHourlyCostUsd: asString(constraints.maxHourlyCostUsd),
      maxTotalCostUsd: asString(constraints.maxTotalCostUsd),
      components,
    },
  };
}

/** Indent width and sequence style of the source, so one edit does not re-indent the whole file. */
function inferLayout(text: string): { indent: number; indentSeq: boolean } {
  const lines = text.split('\n');
  let indent = 0;
  for (const line of lines) {
    const lead = /^( +)\S/.exec(line)?.[1]?.length ?? 0;
    if (lead > 0 && !line.trimStart().startsWith('#') && (indent === 0 || lead < indent)) indent = lead;
  }
  let indentSeq = true;
  for (let i = 0; i + 1 < lines.length; i += 1) {
    const key = /^( *)[^\s#-][^#]*:\s*$/.exec(lines[i] ?? '');
    const next = /^( *)- /.exec(lines[i + 1] ?? '');
    if (key && next) {
      indentSeq = (next[1]?.length ?? 0) > (key[1]?.length ?? 0);
      break;
    }
  }
  return { indent: indent === 0 ? 2 : Math.min(indent, 8), indentSeq };
}

type Path = (string | number)[];

function setValue(
  doc: Document.Parsed,
  path: Path,
  value: number | string | null,
  quoted: boolean,
  prune: boolean,
) {
  if (value === null || value === '') {
    doc.deleteIn(path);
    const parentPath = path.slice(0, -1);
    const parent = doc.getIn(parentPath, true);
    if (prune && isMap(parent) && parent.items.length === 0) doc.deleteIn(parentPath);
    return;
  }
  const node = doc.getIn(path, true);
  if (isScalar(node)) {
    // Editing the node in place keeps its comment and style.
    node.value = value;
    if (quoted) node.type = 'QUOTE_DOUBLE';
    return;
  }
  const created = doc.createNode(value);
  if (quoted && isScalar(created)) created.type = 'QUOTE_DOUBLE';
  doc.setIn(path, created);
}

/**
 * Applies form edits through the YAML `Document` API: comments and untouched fields stay, long
 * lines are not reflowed (`lineWidth: 0`), and constraints stay quoted strings. A text that does not
 * parse safely comes back unchanged.
 */
export function applyFormPatch(yamlText: string, patch: SpecFormPatch): string {
  const parsed = parseSafe(yamlText);
  if (!parsed.ok) return yamlText;
  // A copy: `parseSafe` caches its document and the patch mutates it.
  const doc = parseDocument(yamlText, { ...YAML_OPTIONS, lineCounter: new LineCounter() });
  try {
    if (patch.ttlHours !== undefined) setValue(doc, ['spec', 'ttl', 'hours'], patch.ttlHours, false, true);
    if (patch.planningProfile !== undefined)
      setValue(doc, ['spec', 'planningProfile'], patch.planningProfile, false, false);
    if (patch.maxHourlyCostUsd !== undefined)
      setValue(doc, ['spec', 'constraints', 'maxHourlyCostUsd'], patch.maxHourlyCostUsd, true, true);
    if (patch.maxTotalCostUsd !== undefined)
      setValue(doc, ['spec', 'constraints', 'maxTotalCostUsd'], patch.maxTotalCostUsd, true, true);
    const components = doc.getIn(['spec', 'components'], true);
    for (const [name, change] of Object.entries(patch.components ?? {})) {
      if (!isSeq(components)) break;
      const index = components.items.findIndex((item) => isMap(item) && String(item.get('name')) === name);
      if (index === -1) continue;
      const base: Path = ['spec', 'components', index];
      if (change.port !== undefined) setValue(doc, [...base, 'port'], change.port, false, false);
      if (change.expose !== undefined) setValue(doc, [...base, 'expose'], change.expose, false, false);
      if (change.size !== undefined) setValue(doc, [...base, 'size'], change.size, false, false);
      if (change.healthPath !== undefined)
        setValue(doc, [...base, 'healthCheck', 'path'], change.healthPath, false, true);
    }
    let out = doc.toString({ lineWidth: 0, ...inferLayout(yamlText) });
    if (!yamlText.endsWith('\n') && out.endsWith('\n')) out = out.slice(0, -1);
    return out;
  } catch {
    return yamlText;
  }
}

/** The smallest single replacement that turns `from` into `to` (common prefix and suffix trimmed). */
export function minimalChange(from: string, to: string): { from: number; to: number; insert: string } | null {
  if (from === to) return null;
  let start = 0;
  const max = Math.min(from.length, to.length);
  while (start < max && from.charCodeAt(start) === to.charCodeAt(start)) start += 1;
  let endFrom = from.length;
  let endTo = to.length;
  while (endFrom > start && endTo > start && from.charCodeAt(endFrom - 1) === to.charCodeAt(endTo - 1)) {
    endFrom -= 1;
    endTo -= 1;
  }
  return { from: start, to: endFrom, insert: to.slice(start, endTo) };
}
