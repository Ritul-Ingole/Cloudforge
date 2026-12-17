import { COMPONENT_CONFIDENCE_FIELDS } from '@cloudforge/contracts';
import type {
  AnalysisComponent,
  AnalysisEdge,
  AnalysisResult,
  Confidence,
  Finding,
} from '@cloudforge/contracts';
import type { AnalysisInput } from '../sources/types.js';
import { detectCompose } from './compose.js';
import { EvidenceBook, remapEvidenceIds } from './evidence.js';
import { cycleFindings } from './findings.js';
import { detectLayout } from './layout.js';
import { detectManifest } from './manifest.js';
import { detectNodeSingle } from './node-single.js';
import { sortComponents, sortEdges, sortFindings, sortSuggestions } from './sort.js';
import type { Detected } from './types.js';

export const ANALYZER_VERSION = '1.0.0';

const RANK: Record<Confidence, number> = { low: 0, medium: 1, high: 2 };
const lowest = (a: Confidence, b: Confidence): Confidence => (RANK[a] <= RANK[b] ? a : b);
const capMedium = (c: Confidence): Confidence => lowest(c, 'medium');

/** The lowest confidence among the identity fields the component has. */
function overallConfidence(c: AnalysisComponent): Confidence {
  let result: Confidence = 'high';
  for (const key of COMPONENT_CONFIDENCE_FIELDS) {
    const value = c.fieldConfidence[key];
    if (value !== undefined) result = lowest(result, value);
  }
  return result;
}

const EMPTY: Detected = { components: [], edges: [], findings: [], suggestions: [], unsupported: false };

/**
 * Analyses one project root. Pure function of `input`: it reads no files, runs nothing and uses no
 * network. Output is fully sorted and evidence ids are final, so equal inputs give equal JSON.
 *
 * @see docs/specs/REPO_INTELLIGENCE.md#5-detectors
 */
export function analyzeSnapshot(input: AnalysisInput, rootPath: string): AnalysisResult {
  const files = new Map(input.files.map((f) => [f.path, f.content]));
  const existence = new Set<string>([...input.existence, ...files.keys()]);
  const detectorInput = { files, existence };
  const book = new EvidenceBook();

  const choice = detectLayout(existence);
  let detected: Detected = EMPTY;
  if (choice.layout === 'manifest') detected = detectManifest(detectorInput, choice.file, book);
  else if (choice.layout === 'compose') detected = detectCompose(detectorInput, choice.file, book);
  else if (choice.layout === 'node-single') detected = detectNodeSingle(detectorInput, book);

  const unsupported = choice.layout === 'none' || detected.unsupported;
  const capped = choice.capMedium;

  let components: AnalysisComponent[] = unsupported
    ? []
    : detected.components.map((c) => {
        const fieldConfidence = capped
          ? Object.fromEntries(Object.entries(c.fieldConfidence).map(([k, v]) => [k, capMedium(v)]))
          : c.fieldConfidence;
        const withFields = { ...c, fieldConfidence };
        return { ...withFields, confidence: overallConfidence(withFields) };
      });
  const names = new Set(components.map((c) => c.name));
  let edges: AnalysisEdge[] = unsupported
    ? []
    : detected.edges
        .filter((e) => names.has(e.from) && names.has(e.to))
        .map((e) => (capped ? { ...e, confidence: capMedium(e.confidence) } : e));

  const findings: Finding[] = [...input.findings, ...choice.findings, ...detected.findings];
  if (!unsupported) findings.push(...cycleFindings(components, edges));

  const keep = new Set<string>();
  for (const item of [...components, ...edges]) for (const token of item.evidence) keep.add(token);
  const { evidence, remap } = book.finalize(keep);
  components = components.map((c) => ({ ...c, evidence: remapEvidenceIds(c.evidence, remap) }));
  edges = edges.map((e) => ({ ...e, evidence: remapEvidenceIds(e.evidence, remap) }));

  return {
    analyzerVersion: ANALYZER_VERSION,
    layout: choice.layout,
    status: unsupported ? 'unsupported' : 'succeeded',
    rootPath,
    commitSha: input.commitSha,
    treeDigest: input.treeDigest,
    components: sortComponents(components),
    edges: sortEdges(edges),
    evidence,
    findings: sortFindings(findings),
    suggestions: sortSuggestions(unsupported ? [] : detected.suggestions),
    stats: {
      filesScanned: input.files.length,
      bytesScanned: input.files.reduce((sum, f) => sum + new TextEncoder().encode(f.content).length, 0),
    },
  };
}
