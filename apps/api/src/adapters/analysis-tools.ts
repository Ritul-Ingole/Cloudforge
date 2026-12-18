import type { AnalysisToolsPort } from '@cloudforge/application';
import { applyOverrides, draftSpecFromAnalysis } from '@cloudforge/repo-intel';

/**
 * The analysis logic the specs service needs, backed by `repo-intel`. The types are structurally
 * equal, so the functions are passed through.
 *
 * @see docs/architecture/MODULES.md#52-dependency-injection
 */
export function createAnalysisTools(): AnalysisToolsPort {
  return { applyOverrides, draftSpecFromAnalysis };
}
