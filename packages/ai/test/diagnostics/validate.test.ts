import { describe, expect, it } from 'vitest';
import { buildDiagnosisInput, verifyDiagnosisEvidence } from '../../src/index.js';
import type { DiagnosisReport } from '../../src/index.js';

const input = buildDiagnosisInput({
  operation: {
    type: 'apply',
    phase: 'verify_health',
    failureCode: 'HEALTH_CHECK_FAILED',
    failureClass: 'non_retryable',
  },
  attempt: 1,
  targetKind: 'local_docker',
  plan: null,
  health: [],
  logLines: [
    { seq: 118, level: 'warn', phase: 'verify_health', message: 'api: connection refused' },
    { seq: 119, level: 'error', phase: 'verify_health', message: 'health check failed' },
  ],
});

const hypothesis = {
  title: 'The api did not start',
  explanation: 'The port is closed.',
  likelihood: 'medium' as const,
  evidence: ['L118', 'F:operation.failureCode'],
  suggestedChecks: [],
};

const report = (over: Partial<DiagnosisReport> = {}): DiagnosisReport => ({
  summary: 'The health check failed.',
  knownFacts: [{ text: 'The api refused the connection.', evidence: ['L118'] }],
  hypotheses: [hypothesis],
  suggestedActions: [{ kind: 'check_logs', description: 'Read the log.' }],
  ...over,
});

describe('verifyDiagnosisEvidence', () => {
  it('keeps a report whose evidence is all in the input', () => {
    const out = verifyDiagnosisEvidence(report(), input);
    expect(out.report).toEqual(report());
    expect(out).toMatchObject({ droppedEvidence: 0, droppedHypotheses: 0, droppedFacts: 0 });
  });

  it('T-AI-08 drops invented log IDs and keeps the rest of the evidence', () => {
    const out = verifyDiagnosisEvidence(
      report({
        hypotheses: [{ ...hypothesis, evidence: ['L118', 'L999', 'L5000'] }],
      }),
      input,
    );
    expect(out.report.hypotheses[0]?.evidence).toEqual(['L118']);
    expect(out.droppedEvidence).toBe(2);
    expect(out.droppedHypotheses).toBe(0);
  });

  it('T-AI-08 accepts F:operation.failureCode and drops F:operation.secret', () => {
    const out = verifyDiagnosisEvidence(
      report({
        hypotheses: [{ ...hypothesis, evidence: ['F:operation.failureCode', 'F:operation.secret'] }],
      }),
      input,
    );
    expect(out.report.hypotheses[0]?.evidence).toEqual(['F:operation.failureCode']);
    expect(out.droppedEvidence).toBe(1);
  });

  it('T-AI-08 drops a hypothesis left without evidence and counts it', () => {
    const out = verifyDiagnosisEvidence(
      report({
        hypotheses: [
          { ...hypothesis, evidence: ['L1', 'L2'] },
          { ...hypothesis, title: 'Kept', evidence: ['L119'] },
        ],
      }),
      input,
    );
    expect(out.report.hypotheses.map((h) => h.title)).toEqual(['Kept']);
    expect(out.droppedHypotheses).toBe(1);
    expect(out.droppedEvidence).toBe(2);
  });

  it('T-AI-08 drops a known fact left without evidence, and keeps the summary as written', () => {
    const out = verifyDiagnosisEvidence(
      report({ knownFacts: [{ text: 'Invented.', evidence: ['L42'] }], hypotheses: [] }),
      input,
    );
    expect(out.report.knownFacts).toEqual([]);
    expect(out.report.hypotheses).toEqual([]);
    expect(out.report.summary).toBe('The health check failed.');
    expect(out.droppedFacts).toBe(1);
  });

  it('keeps the suggested actions untouched', () => {
    const out = verifyDiagnosisEvidence(report({ hypotheses: [] }), input);
    expect(out.report.suggestedActions).toEqual(report().suggestedActions);
  });
});
