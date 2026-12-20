/**
 * Line sanitizing for Terraform output: exact-match redaction of secret values, documented patterns, and
 * caps on lines and characters.
 *
 * @see docs/specs/TERRAFORM_EXECUTION.md#7-process-execution-terraform-runner
 */

export const MAX_LINES_PER_ATTEMPT = 5_000;
export const MAX_LINE_CHARS = 2_000;
/** A line still open after this many characters is emitted in pieces, so memory stays bounded. */
export const MAX_PARTIAL_CHARS = 64 * 1024;

const REDACTED = '[REDACTED]';

const PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/AKIA[0-9A-Z]{16}/g, REDACTED],
  [/ASIA[0-9A-Z]{16}/g, REDACTED],
  [/(secret|password|token)=\S+/gi, `$1=${REDACTED}`],
  [/postgres(ql)?:\/\/[^:\s]+:[^@\s]+@/gi, `postgres$1://${REDACTED}@`],
  [/Bearer\s+\S+/g, `Bearer ${REDACTED}`],
];

/**
 * Returns a function that replaces every secret value with `[REDACTED]`. Values are matched as plain
 * strings (never compiled into a RegExp), longest first, and empty values are skipped. The documented
 * patterns run after the exact values.
 */
export function createSecretRedactor(values: string[]): (line: string) => string {
  const exact = [...new Set(values)].filter((value) => value.length > 0).sort((a, b) => b.length - a.length);
  return (line) => {
    let out = line;
    for (const value of exact) out = out.split(value).join(REDACTED);
    for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
    return out;
  };
}

/** Line count shared by stdout and stderr of one attempt. */
export type LineBudget = { lines: number; truncated: boolean };

export function createLineBudget(): LineBudget {
  return { lines: 0, truncated: false };
}

/**
 * Splits text chunks into lines. Each complete line is redacted in full, then `observe` sees it (for
 * error markers and the stderr tail), then `sink` receives it cut to MAX_LINE_CHARS. Once the budget is
 * used up, `sink` gets one notice line and nothing else.
 *
 * A line that reaches MAX_PARTIAL_CHARS before its newline is emitted in pieces. A secret split across
 * two pieces would not match, which is the known limit of this splitter.
 */
export function createLineStream(
  redact: (line: string) => string,
  budget: LineBudget,
  sink: (line: string) => void,
  observe?: (line: string) => void,
) {
  let pending = '';

  const emit = (raw: string): void => {
    const safe = redact(raw);
    observe?.(safe);
    if (budget.truncated) return;
    if (budget.lines >= MAX_LINES_PER_ATTEMPT) {
      budget.truncated = true;
      sink(`[output truncated after ${String(MAX_LINES_PER_ATTEMPT)} lines]`);
      return;
    }
    budget.lines += 1;
    sink(safe.length > MAX_LINE_CHARS ? safe.slice(0, MAX_LINE_CHARS) : safe);
  };

  return {
    push(text: string): void {
      pending += text;
      let newline = pending.indexOf('\n');
      while (newline !== -1) {
        emit(pending.slice(0, newline).replace(/\r$/, ''));
        pending = pending.slice(newline + 1);
        newline = pending.indexOf('\n');
      }
      if (pending.length > MAX_PARTIAL_CHARS) {
        emit(pending.slice(0, MAX_PARTIAL_CHARS));
        pending = pending.slice(MAX_PARTIAL_CHARS);
      }
    },
    end(): void {
      if (pending.length > 0) emit(pending.replace(/\r$/, ''));
      pending = '';
    },
  };
}
