/**
 * The Diagnostics output schema is defined once in `@cloudforge/contracts` (AI.md section 5.3). This module re-exports
 * it so the AI package has one import path for it.
 */
export { DiagnosisReportSchema } from '@cloudforge/contracts';
export type { DiagnosisReport } from '@cloudforge/contracts';
