export { MODULE_CATALOG } from './catalog/catalog.js';
export { allowedResourceTypes } from './catalog/allowed-types.js';
export type { ModuleCatalog, ModuleDef } from './catalog/types.js';
export { COMPILER_VERSION } from './version.js';
export { compile } from './compile.js';
export { computePlanDigest } from './document.js';
export type {
  Candidate,
  CompileResult,
  GraphNode,
  PlanDocument,
  PlanInputs,
  RejectedPlanDocument,
} from './document.js';
export { Dec } from './cost/decimal.js';
export { pricingFor } from './cost/pricing.js';
export { POLICY_RULESET_VERSION, policyVersion } from './policy/registry.js';
export {
  EXECUTION_RULES,
  evaluateExecutionPolicies,
  replaceAllowedTypes,
  supportsLabelsTypes,
} from './policy/execution-rules.js';
export type { ExecutionPolicyInput } from './policy/execution-rules.js';
export type { CompileInput, EnvironmentIR, GraphEdge, IRResource } from './types.js';
