import type { AnalysisResult } from '@cloudforge/contracts';
import { estimateTokens } from '../tokens.js';
import type { ArchitectAnalysisComponent, ArchitectContext } from '../provider.js';
import { redactBaseSpec } from './redact.js';
import { SYSTEM_PROMPT, buildUserMessage } from './template.js';

/** The fixed limits of AI.md section 4.2. */
export const ARCHITECT_LIMITS: ArchitectContext['limits'] = {
  maxComponents: 6,
  ttlHours: { min: 1, max: 72 },
  sizes: ['auto', 'xs', 's', 'm'],
  componentTypes: ['container-service', 'postgres'],
  outputs: {
    postgres: ['host', 'port', 'database', 'user', 'password', 'connectionUrl'],
    'container-service': ['internalUrl'],
  },
};

export type ArchitectTargetInput = { name: string; kind: 'local_docker' | 'simulated' | 'aws' };

export type BuildContextInput = {
  targets: ArchitectTargetInput[];
  /** The analysis result, or null. Only the fields the context lists are read; anything else is ignored. */
  analysis: AnalysisResult | null;
  baseSpecYaml: string | null;
  /** Secret names only. Values never reach this function. */
  secretNames: string[];
};

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const unique = (values: string[]): string[] => [...new Set(values)].sort(byText);

function componentOf(c: AnalysisResult['components'][number]): ArchitectAnalysisComponent {
  return {
    name: c.name,
    type: c.type,
    port: c.port,
    expose: c.expose,
    build: c.build === null ? null : { context: c.build.context, dockerfile: c.build.dockerfile },
    healthPath: c.healthCheck === null ? null : c.healthCheck.path,
    postgres: c.postgres === null ? null : { database: c.postgres.database, user: c.postgres.user },
    envNames: unique(c.env.map((e) => e.name)),
    evidence: [...c.evidence],
  };
}

/**
 * The data-only context of AI.md section 4.2. Each field is copied by name from an explicit whitelist. Objects are never
 * copied whole, so a field that is not listed here (a README text, file contents, env values) cannot reach the model.
 */
export function buildArchitectContext(input: BuildContextInput): ArchitectContext {
  const analysis = input.analysis;
  return {
    targets: [...input.targets]
      .sort((a, b) => byText(a.name, b.name))
      .map((t) => ({ name: t.name, kind: t.kind, regions: [] })),
    limits: ARCHITECT_LIMITS,
    analysis:
      analysis === null
        ? null
        : {
            layout: analysis.layout,
            components: analysis.components.map(componentOf),
            edges: analysis.edges.map((e) => ({
              from: e.from,
              to: e.to,
              kind: e.kind,
              evidence: [...e.evidence],
            })),
            findingCodes: unique(analysis.findings.map((f) => f.code)),
          },
    // Env values are hidden here, so both copies in the user message are covered.
    baseSpecYaml: input.baseSpecYaml === null ? null : redactBaseSpec(input.baseSpecYaml).yaml,
    secretNames: unique(input.secretNames),
  };
}

/** Estimated input tokens of one call: the system text and the user message, one token per 3.5 characters. */
export function estimateInputTokens(ctx: ArchitectContext, prompt: string): number {
  return estimateTokens(SYSTEM_PROMPT.length + buildUserMessage(ctx, ctx.baseSpecYaml, prompt).length);
}

/**
 * Fits the context into the input budget (AI.md section 4.1, step 2). Drops the analysis findings first, then the base
 * spec. Returns null when the request is still over budget, which the caller reports as `413 AI_INPUT_TOO_LARGE`.
 */
export function fitToTokenBudget(
  ctx: ArchitectContext,
  prompt: string,
  budget = 8000,
): { ctx: ArchitectContext; dropped: ('findings' | 'baseSpec')[] } | null {
  const fits = (c: ArchitectContext): boolean => estimateInputTokens(c, prompt) <= budget;
  if (fits(ctx)) return { ctx, dropped: [] };

  const dropped: ('findings' | 'baseSpec')[] = [];
  let next = ctx;
  if (next.analysis !== null && next.analysis.findingCodes.length > 0) {
    next = { ...next, analysis: { ...next.analysis, findingCodes: [] } };
    dropped.push('findings');
    if (fits(next)) return { ctx: next, dropped };
  }
  if (next.baseSpecYaml !== null) {
    next = { ...next, baseSpecYaml: null };
    dropped.push('baseSpec');
    if (fits(next)) return { ctx: next, dropped };
  }
  return null;
}
