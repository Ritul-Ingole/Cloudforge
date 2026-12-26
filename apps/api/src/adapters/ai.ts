import {
  DIAGNOSTICS_TEMPLATE_VERSION,
  buildArchitectContext,
  buildDiagnosisInput,
  estimateDiagnosisTokens,
  estimateInputTokens,
  fitDiagnosisInput,
  fitToTokenBudget,
  runArchitectPipeline,
  runDiagnosticsPipeline,
  TEMPLATE_VERSION,
} from '@cloudforge/ai';
import type { ModelProvider } from '@cloudforge/ai';
import type { Telemetry } from '@cloudforge/core';
import { assembleCompileInput } from '@cloudforge/application';
import type {
  ArchitectOutcome,
  ArchitectPort,
  ArchitectRequest,
  DiagnosticsOutcome,
  DiagnosticsPort,
  DiagnosticsRequest,
} from '@cloudforge/application';
import { compile } from '@cloudforge/compiler';
import type { CompileInput } from '@cloudforge/compiler';

/**
 * The Architect port backed by `@cloudforge/ai`. It builds the context from the plain data the service loads, calls
 * the provider through the pipeline, and maps the compile input of a spec. The application package never sees the AI
 * package.
 *
 * @see docs/architecture/MODULES.md#52-dependency-injection
 */
export function createArchitectAdapter(deps: { provider: ModelProvider }): ArchitectPort {
  const { provider } = deps;

  function contextOf(req: ArchitectRequest) {
    const built = buildArchitectContext({
      targets: req.targets.map((t) => ({ name: t.name, kind: t.kind })),
      analysis: req.analysis,
      baseSpecYaml: req.baseSpecYaml,
      secretNames: req.secretNames,
    });
    return fitToTokenBudget(built, req.prompt);
  }

  return {
    prepare(req) {
      const fitted = contextOf(req);
      if (fitted === null) return null;
      return {
        estimatedInputTokens: estimateInputTokens(fitted.ctx, req.prompt),
        templateVersion: TEMPLATE_VERSION,
        provider: provider.id,
        modelId: provider.modelId,
      };
    },

    async run(req): Promise<ArchitectOutcome> {
      const fitted = contextOf(req);
      if (fitted === null) throw new Error('The request does not fit the input budget; call prepare first.');
      const result = await runArchitectPipeline(
        { provider, compile },
        {
          organizationId: req.organizationId,
          prompt: req.prompt,
          context: fitted.ctx,
          baseSpecYaml: req.baseSpecYaml,
          evidenceIds: req.analysis === null ? [] : req.analysis.evidence.map((e) => e.id),
          compileInputFor(spec: CompileInput['spec']): CompileInput | null {
            const target = req.targets.find((t) => t.name === spec.target);
            if (target === undefined) return null;
            return assembleCompileInput({
              organizationId: req.organizationId,
              environment: { id: req.projectId, name: 'proposal-preview' },
              action: 'create',
              spec,
              commitSha: req.commitSha,
              target,
              orgPolicy: req.orgPolicy,
              secretNames: req.secretNames,
              repositoryTrustedForBuild: req.repositoryTrustedForBuild,
              requestedProfile: undefined,
            });
          },
        },
      );
      if (result.kind === 'provider_error') {
        // `invalid_response` never reaches here: the pipeline sends it down the repair path.
        const code = result.code === 'invalid_response' ? 'unavailable' : result.code;
        return { kind: 'provider_error', code, usage: result.usage, latencyMs: result.latencyMs };
      }
      return result;
    },
  };
}

/**
 * The Diagnostics port backed by `@cloudforge/ai`. It builds the sanitized input from the plain data the service loads
 * (health results are not stored, so the health list is empty), fits it to the input budget and runs the pipeline.
 */
export function createDiagnosticsAdapter(deps: { provider: ModelProvider }): DiagnosticsPort {
  const { provider } = deps;

  function inputOf(req: DiagnosticsRequest) {
    const built = buildDiagnosisInput({
      operation: req.operation,
      attempt: req.attempt,
      targetKind: req.targetKind,
      plan: req.plan,
      health: [],
      logLines: req.logLines,
    });
    return fitDiagnosisInput(built);
  }

  return {
    prepare(req) {
      const input = inputOf(req);
      if (input === null) return null;
      return {
        estimatedInputTokens: estimateDiagnosisTokens(input),
        templateVersion: DIAGNOSTICS_TEMPLATE_VERSION,
        provider: provider.id,
        modelId: provider.modelId,
      };
    },

    async run(req): Promise<DiagnosticsOutcome> {
      const input = inputOf(req);
      if (input === null) throw new Error('The input does not fit the budget; call prepare first.');
      const result = await runDiagnosticsPipeline(
        { provider },
        { organizationId: req.organizationId, diagnosis: input },
      );
      if (result.kind === 'provider_error') {
        // `invalid_response` never reaches here: the pipeline sends it down the repair path.
        const code = result.code === 'invalid_response' ? 'unavailable' : result.code;
        return { kind: 'provider_error', code, usage: result.usage, latencyMs: result.latencyMs };
      }
      return result;
    },
  };
}

/**
 * Wraps a model provider so every call runs inside an `ai.generate` span and records `cf_ai_requests_total`,
 * `cf_ai_latency_seconds` and `cf_ai_tokens_total`. Span attributes are the feature and provider only; prompts and
 * model output never reach telemetry. A thrown error counts as status `error`.
 *
 * @see docs/operations/OBSERVABILITY.md#2-metrics
 */
export function instrumentProvider(provider: ModelProvider, telemetry: Telemetry): ModelProvider {
  return {
    id: provider.id,
    modelId: provider.modelId,
    generateStructured(req) {
      const feature = req.metadata.feature;
      const labels = { feature, provider: provider.id };
      const started = performance.now();
      return telemetry.withSpan(
        'ai.generate',
        { 'cf.ai.feature': feature, 'cf.ai.provider': provider.id },
        async () => {
          let status = 'success';
          try {
            const res = await provider.generateStructured(req);
            telemetry.record('cf_ai_tokens_total', res.usage.inputTokens, { feature, direction: 'input' });
            telemetry.record('cf_ai_tokens_total', res.usage.outputTokens, { feature, direction: 'output' });
            return res;
          } catch (err) {
            status = 'error';
            throw err;
          } finally {
            telemetry.record('cf_ai_requests_total', 1, { ...labels, status });
            telemetry.record('cf_ai_latency_seconds', (performance.now() - started) / 1000, labels);
          }
        },
      );
    },
  };
}
