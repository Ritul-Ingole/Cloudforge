import type { DiagnosisReport } from '@cloudforge/contracts';
import { evidenceIdsOf } from './input.js';
import type { DiagnosisInput } from './input.js';

export type VerifiedDiagnosis = {
  report: DiagnosisReport;
  /** Evidence IDs removed because the input has no such line or field. */
  droppedEvidence: number;
  /** Hypotheses removed because none of their evidence was left. */
  droppedHypotheses: number;
  /** Known facts removed for the same reason. */
  droppedFacts: number;
};

/**
 * Post-validation of AI.md section 5.3: evidence IDs that are not in the input are dropped, and a hypothesis (or known
 * fact) left without evidence is dropped. The summary and everything else stay as the model wrote them.
 */
export function verifyDiagnosisEvidence(report: DiagnosisReport, input: DiagnosisInput): VerifiedDiagnosis {
  const known = evidenceIdsOf(input);
  let droppedEvidence = 0;
  const keep = (ids: string[]): string[] => {
    const kept = ids.filter((id) => known.has(id));
    droppedEvidence += ids.length - kept.length;
    return kept;
  };
  const knownFacts = report.knownFacts
    .map((fact) => ({ ...fact, evidence: keep(fact.evidence) }))
    .filter((fact) => fact.evidence.length > 0);
  const hypotheses = report.hypotheses
    .map((h) => ({ ...h, evidence: keep(h.evidence) }))
    .filter((h) => h.evidence.length > 0);
  return {
    report: { ...report, knownFacts, hypotheses },
    droppedEvidence,
    droppedHypotheses: report.hypotheses.length - hypotheses.length,
    droppedFacts: report.knownFacts.length - knownFacts.length,
  };
}
