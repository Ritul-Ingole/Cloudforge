import type { AnalysisResult, ComponentOverridesDoc } from '@cloudforge/contracts';
import type { EnvironmentSpecV1, Issue } from '@cloudforge/spec';

/**
 * Analysis logic the specs service needs but may not import (`application` may not depend on
 * `repo-intel`). The API adapter implements it with `applyOverrides` and `draftSpecFromAnalysis`.
 *
 * @see docs/architecture/MODULES.md#52-dependency-injection
 */
export type AnalysisToolsPort = {
  /** The effective result: the stored analysis with the project's overrides applied. Pure. */
  applyOverrides(result: AnalysisResult, overrides: ComponentOverridesDoc): AnalysisResult;
  /** A draft spec for the effective result. Never throws. */
  draftSpecFromAnalysis(
    effective: AnalysisResult,
    opts: { name: string; target: string; ttlHours?: number },
  ): { ok: true; spec: EnvironmentSpecV1; notes: string[] } | { ok: false; issues: Issue[] };
};
