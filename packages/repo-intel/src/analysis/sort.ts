import type { AnalysisComponent, AnalysisEdge, Finding } from '@cloudforge/contracts';
import { compareUtf8 } from '../sources/tree-digest.js';
import type { Suggestion } from './types.js';

// All ordering in the analyzer uses the UTF-8 bytes of the strings (`compareUtf8`). Never use
// `localeCompare`: its result depends on the process locale and would change digests.

/** Orders optional strings; `null` and `undefined` sort before any string. */
export function compareNullable(a: string | null | undefined, b: string | null | undefined): number {
  if (a == null) return b == null ? 0 : -1;
  if (b == null) return 1;
  return compareUtf8(a, b);
}

/** Orders optional numbers; `null` sorts before any number. */
export function compareNullableNumber(a: number | null, b: number | null): number {
  if (a === null) return b === null ? 0 : -1;
  if (b === null) return 1;
  return a - b;
}

const SEVERITY_RANK = { error: 0, warning: 1, info: 2 } as const;

/** Components by name. */
export function sortComponents(components: AnalysisComponent[]): AnalysisComponent[] {
  return [...components].sort((a, b) => compareUtf8(a.name, b.name));
}

/** Edges by (from, to, kind), then provenance so equal triples stay stable. */
export function sortEdges(edges: AnalysisEdge[]): AnalysisEdge[] {
  return [...edges].sort(
    (a, b) =>
      compareUtf8(a.from, b.from) ||
      compareUtf8(a.to, b.to) ||
      compareUtf8(a.kind, b.kind) ||
      compareUtf8(a.provenance, b.provenance),
  );
}

/** Findings by (severity error to info, code, file, pointer); message and meta break ties. */
export function sortFindings(findings: Finding[]): Finding[] {
  return [...findings].sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      compareUtf8(a.code, b.code) ||
      compareNullable(a.file, b.file) ||
      compareNullable(a.pointer, b.pointer) ||
      compareUtf8(a.message, b.message) ||
      compareUtf8(JSON.stringify(a.meta ?? null), JSON.stringify(b.meta ?? null)),
  );
}

/** Suggestions by (code, component, message). */
export function sortSuggestions(suggestions: Suggestion[]): Suggestion[] {
  return [...suggestions].sort(
    (a, b) =>
      compareUtf8(a.code, b.code) ||
      compareNullable(a.component, b.component) ||
      compareUtf8(a.message, b.message),
  );
}
