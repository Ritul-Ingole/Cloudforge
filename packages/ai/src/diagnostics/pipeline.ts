import { DiagnosisReportSchema } from '@cloudforge/contracts';
import type { DiagnosisReport, Issue } from '@cloudforge/contracts';
import { z } from 'zod';
import { computeCaseKey } from '../case-key.js';
import { AiProviderError } from '../errors.js';
import type { AiProviderErrorCode } from '../errors.js';
import type { ModelProvider, StructuredRequest } from '../provider.js';
import { serializeDiagnosisInput } from './input.js';
import type { DiagnosisInput } from './input.js';
import {
  DIAGNOSTICS_SYSTEM_PROMPT,
  DIAGNOSTICS_TEMPLATE_VERSION,
  buildDiagnosisUserMessage,
} from './template.js';
import { verifyDiagnosisEvidence } from './validate.js';

/**
 * The Diagnostics pipeline (AI.md section 5): one provider call, at most one repair round, then the evidence check.
 * The model only advises. Nothing here changes an operation or an environment.
 */

const MAX_OUTPUT_TOKENS = 1500;
const TIMEOUT_MS = 30_000;
const MAX_ISSUES = 20;

export type DiagnosisUsage = { inputTokens: number; outputTokens: number };

export type DiagnosisPipelineResult =
  | {
      kind: 'diagnosis';
      report: DiagnosisReport;
      droppedEvidence: number;
      droppedHypotheses: number;
      droppedFacts: number;
      usage: DiagnosisUsage;
      latencyMs: number;
      repairs: 0 | 1;
      provider: string;
      modelId: string | null;
    }
  | { kind: 'invalid_output'; usage: DiagnosisUsage; latencyMs: number; repairs: 1 }
  | {
      kind: 'provider_error';
      code: AiProviderErrorCode;
      usage: DiagnosisUsage;
      latencyMs: number;
      repairs: 0 | 1;
    };

/** One CloudForge-written issue per schema error. No model text reaches an issue message. */
function issuesOf(error: z.ZodError): Issue[] {
  return error.issues.slice(0, MAX_ISSUES).map((i) => ({
    path: i.path.map((p) => `/${String(p)}`).join(''),
    code: 'ai.output_schema',
    message: 'The output does not match the diagnosis schema.',
    severity: 'error' as const,
  }));
}

function repairMessage(issues: Issue[]): string {
  const list = issues.map((i) => ({ path: i.path ?? '', code: i.code, message: i.message }));
  return `The previous output failed validation: ${JSON.stringify(list)}. Call submit_diagnosis again with a corrected output. Do not change rules.`;
}

type Call = { ok: true; output: unknown } | { ok: false; code: AiProviderErrorCode };

export async function runDiagnosticsPipeline(
  deps: { provider: ModelProvider },
  input: { organizationId: string; diagnosis: DiagnosisInput },
): Promise<DiagnosisPipelineResult> {
  const usage: DiagnosisUsage = { inputTokens: 0, outputTokens: 0 };
  let latencyMs = 0;
  const serialized = serializeDiagnosisInput(input.diagnosis);
  const messages: StructuredRequest['messages'] = [
    { role: 'user', content: buildDiagnosisUserMessage(serialized) },
  ];
  // The key of a canned mock response is the exact serialized input, before the closing tag is neutralized.
  const caseKey = computeCaseKey('diagnostics', serialized);
  const jsonSchema = z.toJSONSchema(DiagnosisReportSchema) as Record<string, unknown>;

  async function call(): Promise<Call> {
    try {
      const res = await deps.provider.generateStructured({
        system: DIAGNOSTICS_SYSTEM_PROMPT,
        messages: [...messages],
        toolName: 'submit_diagnosis',
        jsonSchema,
        maxOutputTokens: MAX_OUTPUT_TOKENS,
        temperature: 0,
        timeoutMs: TIMEOUT_MS,
        metadata: {
          feature: 'diagnostics',
          templateVersion: DIAGNOSTICS_TEMPLATE_VERSION,
          organizationId: input.organizationId,
          caseKey,
        },
      });
      usage.inputTokens += res.usage.inputTokens;
      usage.outputTokens += res.usage.outputTokens;
      latencyMs += res.latencyMs;
      return { ok: true, output: res.output };
    } catch (err) {
      if (!(err instanceof AiProviderError)) throw err;
      if (err.code === 'invalid_response') return { ok: true, output: undefined };
      return { ok: false, code: err.code };
    }
  }

  let repairs: 0 | 1 = 0;
  const first = await call();
  if (!first.ok) return { kind: 'provider_error', code: first.code, usage, latencyMs, repairs };

  let parsed = DiagnosisReportSchema.safeParse(first.output);
  if (!parsed.success) {
    repairs = 1;
    messages.push(
      { role: 'assistant', content: first.output === undefined ? 'null' : JSON.stringify(first.output) },
      { role: 'user', content: repairMessage(issuesOf(parsed.error)) },
    );
    const second = await call();
    if (!second.ok) return { kind: 'provider_error', code: second.code, usage, latencyMs, repairs };
    parsed = DiagnosisReportSchema.safeParse(second.output);
  }
  if (!parsed.success) return { kind: 'invalid_output', usage, latencyMs, repairs: 1 };

  const verified = verifyDiagnosisEvidence(parsed.data, input.diagnosis);
  return {
    kind: 'diagnosis',
    report: verified.report,
    droppedEvidence: verified.droppedEvidence,
    droppedHypotheses: verified.droppedHypotheses,
    droppedFacts: verified.droppedFacts,
    usage,
    latencyMs,
    repairs,
    provider: deps.provider.id,
    modelId: deps.provider.modelId,
  };
}
