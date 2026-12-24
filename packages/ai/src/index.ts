export { AiConfigError, AiProviderError } from './errors.js';
export type { AiProviderErrorCode } from './errors.js';
export { computeCaseKey } from './case-key.js';
export { estimateTokens } from './tokens.js';
export { createModelProvider } from './provider.js';
export type {
  AiConfig,
  AiFeature,
  ArchitectAnalysisComponent,
  ArchitectContext,
  ArchitectProposalRaw,
  DiagnosisReportRaw,
  MockResponseTable,
  ModelProvider,
  StructuredRequest,
  StructuredResponse,
} from './provider.js';
export { createBedrockProvider } from './bedrock/provider.js';
export type { BedrockProviderConfig } from './bedrock/provider.js';
export { createMockProvider } from './mock/provider.js';
export { mockArchitectOutput, mockDiagnosisOutput } from './mock/rules.js';
export { loadMockResponses } from './mock/responses.js';
export { ArchitectProposalSchema } from './architect/schema.js';
export type { ArchitectProposal } from './architect/schema.js';
export {
  ARCHITECT_LIMITS,
  buildArchitectContext,
  estimateInputTokens,
  fitToTokenBudget,
} from './architect/context.js';
export type { ArchitectTargetInput, BuildContextInput } from './architect/context.js';
export {
  SYSTEM_PROMPT,
  TEMPLATE_VERSION,
  buildUserMessage,
  neutralizeWrapperTags,
} from './architect/template.js';
export { runArchitectPipeline } from './architect/pipeline.js';
export type { ArchitectInput, ArchitectPipelineResult, ArchitectUsage } from './architect/pipeline.js';
export { DiagnosisReportSchema } from './diagnostics/schema.js';
export type { DiagnosisReport } from './diagnostics/schema.js';
export {
  MAX_INPUT_TOKENS,
  MAX_LINE_CHARS,
  MAX_LOG_BYTES,
  MAX_LOG_LINES,
  buildDiagnosisInput,
  estimateDiagnosisTokens,
  evidenceIdsOf,
  fitDiagnosisInput,
  serializeDiagnosisInput,
} from './diagnostics/input.js';
export type {
  DiagnosisInput,
  DiagnosisLogLine,
  DiagnosisOperation,
  DiagnosisPlan,
  DiagnosisPlanComponent,
  HealthEntry,
} from './diagnostics/input.js';
export {
  DIAGNOSTICS_SYSTEM_PROMPT,
  DIAGNOSTICS_TEMPLATE_VERSION,
  buildDiagnosisUserMessage,
  neutralizeInputTag,
} from './diagnostics/template.js';
export { verifyDiagnosisEvidence } from './diagnostics/validate.js';
export type { VerifiedDiagnosis } from './diagnostics/validate.js';
export { runDiagnosticsPipeline } from './diagnostics/pipeline.js';
export type { DiagnosisPipelineResult, DiagnosisUsage } from './diagnostics/pipeline.js';
