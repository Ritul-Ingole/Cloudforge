import { ApiConfigSchema, DEFAULTS, ScriptConfigSchema, WorkerConfigSchema } from './schema.js';
import type { ApiConfig, ProcessKind, ScriptConfig, WorkerConfig } from './schema.js';

/** Thrown for invalid configuration. The message lists variable names only; values are never included. */
export class ConfigError extends Error {
  readonly issues: { variable: string; reason: string }[];

  constructor(kind: ProcessKind, issues: { variable: string; reason: string }[]) {
    super(`Invalid ${kind} configuration: ${[...new Set(issues.map((i) => i.variable))].join(', ')}`);
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

// shortcut: Buffers (secrets) are left mutable because Object.freeze throws on non-empty typed arrays; upgrade if a caller needs them immutable.
function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || ArrayBuffer.isView(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

const SCHEMAS = { api: ApiConfigSchema, worker: WorkerConfigSchema, script: ScriptConfigSchema } as const;

/**
 * Validates the environment for one process kind and returns a deep-frozen, typed config. Empty
 * variables count as unset. Throws {@link ConfigError} listing every invalid variable.
 *
 * @see docs/specs/CONFIGURATION.md
 */
export function loadConfig(kind: 'api', env?: NodeJS.ProcessEnv): Readonly<ApiConfig>;
export function loadConfig(kind: 'worker', env?: NodeJS.ProcessEnv): Readonly<WorkerConfig>;
export function loadConfig(kind: 'script', env?: NodeJS.ProcessEnv): Readonly<ScriptConfig>;
export function loadConfig(
  kind: ProcessKind,
  env: NodeJS.ProcessEnv = process.env,
): Readonly<ApiConfig | WorkerConfig | ScriptConfig> {
  const present = Object.entries(env).filter(([, v]) => v !== undefined && v !== '');
  const result = SCHEMAS[kind].safeParse({ ...DEFAULTS[kind], ...Object.fromEntries(present) });
  if (!result.success) {
    throw new ConfigError(
      kind,
      result.error.issues.map((i) => ({ variable: String(i.path[0] ?? '(config)'), reason: i.message })),
    );
  }
  return deepFreeze(result.data);
}
