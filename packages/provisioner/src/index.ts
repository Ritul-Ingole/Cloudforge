export { createProvisionerRegistry } from './registry.js';
export { computeBuildKey } from './build/build-key.js';
export { checkConformance, stripIndex } from './conformance.js';
export { computeExecutionPlanDigest } from './digest.js';
export { createSimulatedAdapter } from './simulated/adapter.js';
export { createLocalDockerAdapter } from './local-docker/adapter.js';
export {
  checkLocalDockerAvailability,
  dockerHostProblem,
  TERRAFORM_MINOR,
} from './local-docker/availability.js';
export { generateEmptyConfig } from './local-docker/generate.js';
export { PLACEHOLDER_DIGEST, layoutOf } from './local-docker/workdir.js';
export { AdapterError, AdapterProcessCrash } from './types.js';
export type {
  AdapterContext,
  ApplyInput,
  ApplyOutput,
  DestroyInput,
  DestroyPlanInput,
  DestroyPlanOutput,
  HealthInput,
  HealthOutput,
  ImageRef,
  ObserveInput,
  ObserveOutput,
  ObservedResource,
  PrepareInput,
  PrepareOutput,
  ProvisionerAdapter,
  ProvisionerDeps,
  ProvisionerTarget,
  BuildSpec,
  LocalDockerSettings,
  SecretMaterial,
  SimulatorFs,
} from './types.js';
export {
  ConformanceReportSchema,
  ExecutionChangeSummarySchema,
  NormalizedChangeSchema,
} from '@cloudforge/contracts';
export type { ConformanceReport, ExecutionChangeSummary, NormalizedChange } from '@cloudforge/contracts';
export { TERRAFORM_COMMANDS, COMMAND_SPECS } from './terraform/commands.js';
export type { TerraformCommand } from './terraform/commands.js';
export { buildTerraformEnv, secretValuesOf, DEFAULT_TERRAFORM_PATH } from './terraform/env.js';
export type { TerraformEnv } from './terraform/env.js';
export { createSecretRedactor } from './terraform/sanitize-stream.js';
export { checkTerraformVersion, runTerraform } from './terraform/runner.js';
export type { TerraformRunOptions, TerraformRunResult } from './terraform/runner.js';
export { parseTerraformPlanJson } from './terraform/plan-json.js';
export type { ParsedPlan } from './terraform/plan-json.js';
export { summarizePlan } from './terraform/summarize.js';
export { escapeTerraformString } from './terraform/escape.js';
export {
  GenerateError,
  generateTerraformConfig,
  serializeConfig,
  LOCAL_DOCKER_RESOURCE_TYPES,
  PROVIDER_CONSTRAINT,
  REQUIRED_TERRAFORM,
} from './local-docker/generate.js';
export type { ConfigFileName, GenerateInput } from './local-docker/generate.js';
export { createLocalDockerBuildExecutor, buildDockerEnv } from './build/local-docker.js';
export type { LocalDockerDeps } from './build/local-docker.js';
export { BuildError, LOG_TAIL_LINES } from './build/types.js';
export type {
  BuildExecutor,
  BuildRequest,
  BuildResult,
  ContainerBuildRequest,
  PostgresBuildRequest,
} from './build/types.js';
export { imageLabels, checkLabels } from './build/labels.js';
export {
  generatePostgresContext,
  postgresDockerfile,
  PINNED_BASE,
  SEED_MAX_BYTES,
} from './build/postgres-image.js';
export { OUTPUT_CAP_BYTES } from './build/docker-cli.js';
export { generateAwsTerraformConfig, AwsGenerateError } from './aws/generate.js';
export type { AwsGenerateInput, AwsConfigFileName } from './aws/generate.js';
export { ssmParameterName, SsmNameError } from './aws/ssm-names.js';
export { assertEcrDigestRef, ImageRefError } from './aws/images.js';
export { createAwsAdapter } from './aws/adapter.js';
export type { AwsAdapterSettings } from './aws/adapter.js';
export { assertAwsLiveAllowed, guardBlocked } from './aws/guard.js';
export type { GuardInput } from './aws/guard.js';
export { assumeProvisionerRole, ASSUME_DURATION_SECONDS } from './aws/credentials.js';
export type { AssumedCredentials } from './aws/credentials.js';
export { createAwsClients, createBaseStsClient } from './aws/clients.js';
export type { AwsClients, AwsClientsFactory } from './aws/clients.js';
export {
  EXIT as AWS_INVENTORY_EXIT,
  READ_ONLY_COMMANDS,
  SANDBOX_CLUSTER,
  checklistText,
  callerAccount,
  createInventoryClients,
  exitCodeOf,
  findingsOf,
  formatReport,
  inventoryRegion,
  parseEnvironments,
} from './aws/inventory.js';
export type {
  EnvironmentSummary,
  FoundResource,
  InventoryEnvironment,
  QueryFailure,
  RegionReport,
  RuleFinding,
  TaskFinding,
} from './aws/inventory.js';
