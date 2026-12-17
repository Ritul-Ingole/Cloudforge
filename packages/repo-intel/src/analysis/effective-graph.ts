import { COMPONENT_CONFIDENCE_FIELDS } from '@cloudforge/contracts';
import type {
  AnalysisComponent,
  AnalysisEdge,
  AnalysisResult,
  Confidence,
  Finding,
} from '@cloudforge/contracts';
import { compareUtf8 } from '../sources/tree-digest.js';
import { EvidenceBook, remapEvidenceIds } from './evidence.js';
import { cycleFindings } from './findings.js';
import { sortComponents, sortEdges, sortFindings, sortSuggestions } from './sort.js';
import type { Suggestion } from './types.js';

/** Working copy of an analysis result whose evidence ids are provisional tokens. */
export type Graph = {
  components: AnalysisComponent[];
  edges: AnalysisEdge[];
  findings: Finding[];
  suggestions: Suggestion[];
  book: EvidenceBook;
};

const RANK: Record<Confidence, number> = { low: 0, medium: 1, high: 2 };

/** The lowest confidence among the identity fields the component has. */
function overallConfidence(c: AnalysisComponent): Confidence {
  let result: Confidence = 'high';
  for (const key of COMPONENT_CONFIDENCE_FIELDS) {
    const value = c.fieldConfidence[key];
    if (value !== undefined && RANK[value] < RANK[result]) result = value;
  }
  return result;
}

/**
 * Deep-copies `result` for editing. Every evidence id is replaced by a token from a fresh
 * `EvidenceBook`, so new evidence can be added and all ids reassigned by `finishGraph`.
 * The input is never modified.
 */
export function startGraph(result: AnalysisResult): Graph {
  const book = new EvidenceBook();
  const tokens = new Map(
    result.evidence.map((e) => [
      e.id,
      book.add({ file: e.file, pointer: e.pointer, line: e.line, note: e.note }),
    ]),
  );
  const mapIds = (ids: string[]) => ids.flatMap((id) => tokens.get(id) ?? []);
  return {
    components: result.components.map((c) => ({
      ...structuredClone(c),
      evidence: mapIds(c.evidence),
    })),
    edges: result.edges.map((e) => ({ ...structuredClone(e), evidence: mapIds(e.evidence) })),
    findings: structuredClone(result.findings),
    suggestions: structuredClone(result.suggestions),
    book,
  };
}

/**
 * Turns an edited graph back into a sorted result: recomputes component confidence, drops edges and
 * suggestions that point at missing components, re-runs cycle detection on the edge set (replacing
 * any earlier `analysis.dependency_cycle` finding), sorts everything and assigns evidence ids
 * `E1..En` (gap-free) over the evidence that is still referenced.
 *
 * @see docs/specs/REPO_INTELLIGENCE.md#7-graph-provenance-and-cycles
 */
export function finishGraph(base: AnalysisResult, graph: Graph): AnalysisResult {
  const names = new Set(graph.components.map((c) => c.name));
  let components = graph.components.map((c) => ({
    ...c,
    env: [...c.env].sort((a, b) => compareUtf8(a.name, b.name)),
    confidence: overallConfidence(c),
  }));
  let edges = graph.edges.filter((e) => names.has(e.from) && names.has(e.to));
  const findings = [
    ...graph.findings.filter((f) => f.code !== 'analysis.dependency_cycle'),
    ...cycleFindings(components, edges),
  ];

  const keep = new Set<string>();
  for (const item of [...components, ...edges]) for (const token of item.evidence) keep.add(token);
  const { evidence, remap } = graph.book.finalize(keep);
  components = components.map((c) => ({ ...c, evidence: remapEvidenceIds(c.evidence, remap) }));
  edges = edges.map((e) => ({ ...e, evidence: remapEvidenceIds(e.evidence, remap) }));

  return {
    ...base,
    components: sortComponents(components),
    edges: sortEdges(edges),
    evidence,
    findings: sortFindings(findings),
    suggestions: sortSuggestions(
      graph.suggestions.filter((s) => s.component === undefined || names.has(s.component)),
    ),
  };
}
