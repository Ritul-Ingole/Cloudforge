import type { AnalysisComponent, AnalysisEdge, AnalysisResult, Finding } from '@cloudforge/contracts';

export type {
  AnalysisComponent,
  AnalysisComponent as DetectedComponent,
  AnalysisEdge,
  AnalysisEdge as DetectedEdge,
  AnalysisResult,
  Confidence,
  Evidence,
  FieldConfidenceKey,
} from '@cloudforge/contracts';
export type { Finding as AnalysisFinding } from '@cloudforge/contracts';

/** Layouts a project root can have. `none` means no supported layout was found. */
export type Layout = AnalysisResult['layout'];

export type Suggestion = AnalysisResult['suggestions'][number];

/** What one detector returns. Evidence ids are provisional tokens until `EvidenceBook.finalize`. */
export type Detected = {
  components: AnalysisComponent[];
  edges: AnalysisEdge[];
  findings: Finding[];
  suggestions: Suggestion[];
  /** True when the detector decided the project cannot be analysed; components and edges are then empty. */
  unsupported: boolean;
};

/** Read-only view of the analysis input shared by all detectors. */
export type DetectorInput = {
  /** Allowlisted file contents by root-relative path. */
  files: ReadonlyMap<string, string>;
  /** Every file path in the project root (root-relative), used for existence checks only. */
  existence: ReadonlySet<string>;
};
