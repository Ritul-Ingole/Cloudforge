import { LineCounter, isCollection, isNode, parseDocument } from 'yaml';
import type { Evidence } from '@cloudforge/contracts';
import { compareUtf8 } from '../sources/tree-digest.js';
import { compareNullable, compareNullableNumber } from './sort.js';

export type EvidenceInput = { file: string; pointer: string | null; line: number | null; note: string };

/** JSON Pointer (RFC 6901) for path segments. The empty path is the document root (""). */
export function pointerOf(segments: readonly (string | number)[]): string {
  return segments.map((s) => `/${String(s).replaceAll('~', '~0').replaceAll('/', '~1')}`).join('');
}

/**
 * Collects evidence while detectors run and assigns the final ids afterwards. Detectors get a
 * provisional token from `add`; `finalize` sorts every entry and returns the token to `E<n>` map.
 */
export class EvidenceBook {
  private readonly entries = new Map<string, EvidenceInput & { token: string }>();

  /** Registers evidence (identical entries share one token) and returns its provisional token. */
  add(input: EvidenceInput): string {
    const key = JSON.stringify([input.file, input.pointer, input.line, input.note]);
    const known = this.entries.get(key);
    if (known) return known.token;
    const token = `tmp:${String(this.entries.size)}`;
    this.entries.set(key, { ...input, token });
    return token;
  }

  /**
   * Sorts by (file, pointer, line, note) using UTF-8 byte order for strings. A null pointer sorts
   * before any pointer, and a null line before any line. Ids are `E1..En` in that order, assigned only
   * to the tokens in `keep` (evidence that no component or edge refers to is dropped).
   */
  finalize(keep: ReadonlySet<string>): { evidence: Evidence[]; remap: Map<string, string> } {
    const sorted = [...this.entries.values()]
      .filter((entry) => keep.has(entry.token))
      .sort(
        (a, b) =>
          compareUtf8(a.file, b.file) ||
          compareNullable(a.pointer, b.pointer) ||
          compareNullableNumber(a.line, b.line) ||
          compareUtf8(a.note, b.note),
      );
    const remap = new Map<string, string>();
    const evidence = sorted.map((entry, index): Evidence => {
      const id = `E${String(index + 1)}`;
      remap.set(entry.token, id);
      return { id, file: entry.file, pointer: entry.pointer, line: entry.line, note: entry.note };
    });
    return { evidence, remap };
  }
}

/** Replaces provisional tokens by final ids; the result is sorted by the numeric part and unique. */
export function remapEvidenceIds(tokens: readonly string[], remap: ReadonlyMap<string, string>): string[] {
  const ids = new Set<string>();
  for (const token of tokens) {
    const id = remap.get(token);
    if (id !== undefined) ids.add(id);
  }
  return [...ids].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
}

/**
 * Returns a function that maps a YAML path (map keys and sequence indexes) to the 1-based line
 * where that node starts, or null if the path does not exist. Only used on documents that were
 * already parsed safely (no anchors or aliases).
 */
export function createYamlLocator(text: string): (path: readonly (string | number)[]) => number | null {
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { schema: 'core', merge: false, lineCounter });
  return (path) => {
    let node: unknown = doc.contents;
    for (const segment of path) {
      if (!isCollection(node)) return null;
      node = node.get(segment, true);
    }
    if (!isNode(node) || node.range == null) return null;
    return lineCounter.linePos(node.range[0]).line;
  };
}
