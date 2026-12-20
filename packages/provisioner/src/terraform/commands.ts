import type { FailureCode } from '@cloudforge/contracts';

/**
 * The Terraform subcommands the runner may execute, with their argv, timeout and exit codes
 * (TERRAFORM_EXECUTION section 7). No other subcommand exists in code.
 *
 * @see docs/specs/TERRAFORM_EXECUTION.md#7-process-execution-terraform-runner
 */
export const TERRAFORM_COMMANDS = [
  'version',
  'init',
  'validate',
  'plan',
  'plan-destroy',
  'plan-refresh',
  'show-plan',
  'apply-plan',
  'providers-schema',
] as const;

export type TerraformCommand = (typeof TERRAFORM_COMMANDS)[number];

export type CommandSpec = {
  argv(workdir: string, planFile: string): string[];
  timeoutMs: number;
  /** Exit codes that count as success. */
  okExitCodes: readonly number[];
  /** `version` and `show-plan` print data that the runner captures instead of streaming. */
  capturesStdout: boolean;
  /** Only plan commands receive SIGINT on cancellation. */
  cancellable: boolean;
  /** Failure code for a non-zero exit, unless the stderr markers pick a more specific code. */
  failureCode: FailureCode;
};

/** The apply timeout for `aws` targets; `local_docker` uses the spec's 600 s. */
export const APPLY_TIMEOUT_AWS_MS = 1_200_000;

const chdir = (workdir: string): string => `-chdir=${workdir}`;
const PLAN_FLAGS = ['-input=false', '-no-color', '-lock-timeout=60s', '-detailed-exitcode'];

export const COMMAND_SPECS: Readonly<Record<TerraformCommand, CommandSpec>> = {
  version: {
    argv: () => ['version', '-json'],
    timeoutMs: 10_000,
    okExitCodes: [0],
    capturesStdout: true,
    cancellable: false,
    failureCode: 'TF_PLAN_FAILED',
  },
  init: {
    argv: (wd) => [chdir(wd), 'init', '-input=false', '-no-color', '-lockfile=readonly'],
    timeoutMs: 300_000,
    okExitCodes: [0],
    capturesStdout: false,
    cancellable: false,
    failureCode: 'TF_INIT_FAILED',
  },
  validate: {
    argv: (wd) => [chdir(wd), 'validate', '-no-color', '-json'],
    timeoutMs: 60_000,
    okExitCodes: [0],
    capturesStdout: false,
    cancellable: false,
    failureCode: 'TF_PLAN_FAILED',
  },
  plan: {
    argv: (wd) => [chdir(wd), 'plan', ...PLAN_FLAGS, '-out=tfplan'],
    timeoutMs: 300_000,
    okExitCodes: [0, 2],
    capturesStdout: false,
    cancellable: true,
    failureCode: 'TF_PLAN_FAILED',
  },
  'plan-destroy': {
    argv: (wd) => [chdir(wd), 'plan', ...PLAN_FLAGS, '-destroy', '-out=tfplan'],
    timeoutMs: 300_000,
    okExitCodes: [0, 2],
    capturesStdout: false,
    cancellable: true,
    failureCode: 'TF_PLAN_FAILED',
  },
  'plan-refresh': {
    argv: (wd) => [chdir(wd), 'plan', ...PLAN_FLAGS, '-refresh-only', '-out=refresh.tfplan'],
    timeoutMs: 300_000,
    okExitCodes: [0, 2],
    capturesStdout: false,
    cancellable: true,
    failureCode: 'TF_PLAN_FAILED',
  },
  'show-plan': {
    argv: (wd, planFile) => [chdir(wd), 'show', '-json', '-no-color', planFile],
    timeoutMs: 60_000,
    okExitCodes: [0],
    capturesStdout: true,
    cancellable: false,
    failureCode: 'TF_PLAN_FAILED',
  },
  'apply-plan': {
    argv: (wd, planFile) => [chdir(wd), 'apply', '-input=false', '-no-color', '-lock-timeout=60s', planFile],
    timeoutMs: 600_000,
    okExitCodes: [0],
    capturesStdout: false,
    cancellable: false,
    failureCode: 'TF_APPLY_FAILED',
  },
  'providers-schema': {
    argv: (wd) => [chdir(wd), 'providers', 'schema', '-json'],
    timeoutMs: 60_000,
    okExitCodes: [0],
    capturesStdout: false,
    cancellable: false,
    failureCode: 'TF_PLAN_FAILED',
  },
};

/** A saved plan file name: one path segment, no leading dash, so it cannot be read as an option. */
const PLAN_FILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function assertPlanFile(name: string): void {
  if (!PLAN_FILE_PATTERN.test(name)) throw new Error('terraform plan file name is not allowed');
}

/** Looks up a command. Anything outside the allowlist throws, even when the caller bypasses the type. */
export function specFor(cmd: string): CommandSpec {
  if (!Object.hasOwn(COMMAND_SPECS, cmd)) throw new Error(`terraform command "${cmd}" is not allowed`);
  return COMMAND_SPECS[cmd as TerraformCommand];
}
