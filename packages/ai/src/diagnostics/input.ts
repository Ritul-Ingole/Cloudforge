import { sanitizeLine } from '@cloudforge/core';
import { estimateTokens } from '../tokens.js';
import { DIAGNOSTICS_SYSTEM_PROMPT, buildDiagnosisUserMessage } from './template.js';

/**
 * The sanitized input of a diagnosis (AI.md section 5.1). The types here are plain structural types: this module
 * imports nothing from the database or the application package.
 */

export type DiagnosisOperation = {
  type: string;
  phase: string | null;
  failureCode: string | null;
  failureClass: string | null;
};

export type DiagnosisLogLine = {
  seq: number;
  level: 'debug' | 'info' | 'warn' | 'error';
  phase: string | null;
  message: string;
};

export type DiagnosisPlanComponent = {
  name: string;
  type: string;
  port: number;
  expose: string;
  size: string;
};

export type DiagnosisPlan = {
  components: DiagnosisPlanComponent[];
  changeCounts: Record<string, number>;
};

/** One health check result. Health results are not stored today, so the list is empty. */
export type HealthEntry = {
  component: string;
  attempts: number;
  lastStatus: number | null;
  error: string | null;
};

export type DiagnosisInput = {
  operation: DiagnosisOperation & { attempt: number };
  target: { kind: string | null };
  plan: DiagnosisPlan | null;
  health: HealthEntry[];
  logs: { id: string; phase: string | null; level: DiagnosisLogLine['level']; text: string }[];
};

export const MAX_LOG_LINES = 200;
export const MAX_LINE_CHARS = 300;
export const MAX_LOG_BYTES = 12 * 1024;
export const MAX_INPUT_TOKENS = 8000;

/** Lines that mention one of these words never reach the model. */
const SENSITIVE = /(password|secret|token|authorization)/i;
const TRUNCATED = '…[truncated]';

const byteLength = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length;

function clip(text: string): string {
  return text.length <= MAX_LINE_CHARS
    ? text
    : `${text.slice(0, MAX_LINE_CHARS - TRUNCATED.length)}${TRUNCATED}`;
}

/**
 * Builds the model input. Logs: the last 200 lines of the attempt, each through `sanitizeLine`, lines with a sensitive
 * word removed, truncated to 300 characters, at most 12 KiB in total (the oldest lines go first), ids `L<seq>`. The
 * keys are built in a fixed order, so the same data always serializes to the same text.
 */
export function buildDiagnosisInput(i: {
  operation: DiagnosisOperation;
  attempt: number;
  targetKind: string | null;
  plan: DiagnosisPlan | null;
  health: HealthEntry[];
  logLines: DiagnosisLogLine[];
}): DiagnosisInput {
  const kept: DiagnosisInput['logs'] = [];
  for (const line of i.logLines.slice(-MAX_LOG_LINES)) {
    if (SENSITIVE.test(line.message)) continue;
    kept.push({
      id: `L${String(line.seq)}`,
      phase: line.phase,
      level: line.level,
      text: clip(sanitizeLine(line.message)),
    });
  }
  // Newest first until the byte cap is reached, then back to oldest first.
  const logs: DiagnosisInput['logs'] = [];
  let bytes = 0;
  for (const entry of [...kept].reverse()) {
    const size = byteLength(entry) + 1;
    if (bytes + size > MAX_LOG_BYTES) break;
    bytes += size;
    logs.unshift(entry);
  }
  return {
    operation: {
      type: i.operation.type,
      phase: i.operation.phase,
      failureCode: i.operation.failureCode,
      failureClass: i.operation.failureClass,
      attempt: i.attempt,
    },
    target: { kind: i.targetKind },
    plan:
      i.plan === null
        ? null
        : {
            components: i.plan.components.map((c) => ({
              name: c.name,
              type: c.type,
              port: c.port,
              expose: c.expose,
              size: c.size,
            })),
            changeCounts: { ...i.plan.changeCounts },
          },
    health: i.health.map((h) => ({
      component: h.component,
      attempts: h.attempts,
      lastStatus: h.lastStatus,
      error: h.error === null ? null : clip(sanitizeLine(h.error)),
    })),
    logs,
  };
}

/** The exact text of the input: fixed key order, no spaces. This is also the key of a canned mock response. */
export function serializeDiagnosisInput(input: DiagnosisInput): string {
  return JSON.stringify(input);
}

/** Estimated input tokens of one call: the system text and the user message, one token per 3.5 characters. */
export function estimateDiagnosisTokens(input: DiagnosisInput): number {
  const message = buildDiagnosisUserMessage(serializeDiagnosisInput(input));
  return estimateTokens(DIAGNOSTICS_SYSTEM_PROMPT.length + message.length);
}

/**
 * Drops the oldest log lines until the estimate fits the budget. Returns null when it does not fit even with no log
 * lines, which the caller reports as `413 AI_INPUT_TOO_LARGE`.
 */
export function fitDiagnosisInput(input: DiagnosisInput, budget = MAX_INPUT_TOKENS): DiagnosisInput | null {
  let current = input;
  while (estimateDiagnosisTokens(current) > budget) {
    if (current.logs.length === 0) return null;
    current = { ...current, logs: current.logs.slice(1) };
  }
  return current;
}

/**
 * Every evidence ID a report may cite: `L<seq>` of a log line in the input, and `F:<path>` for each dotted path of
 * object keys that exists in the input. Arrays are not entered, so a path never has an index.
 */
export function evidenceIdsOf(input: DiagnosisInput): Set<string> {
  const ids = new Set<string>(input.logs.map((l) => l.id));
  const walk = (value: unknown, path: string): void => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return;
    for (const [key, child] of Object.entries(value)) {
      const next = path === '' ? key : `${path}.${key}`;
      ids.add(`F:${next}`);
      walk(child, next);
    }
  };
  walk(input, '');
  return ids;
}
