const REDACTED = '[REDACTED]';
const TRUNCATED_SUFFIX = '…[truncated]';

/** Pattern redactions from TERRAFORM_EXECUTION §7 rule 3. Order matters only for readability. */
const PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/AKIA[0-9A-Z]{16}/g, REDACTED],
  [/ASIA[0-9A-Z]{16}/g, REDACTED],
  [/(secret|password|token)=\S+/gi, `$1=${REDACTED}`],
  [/(postgres(?:ql)?:\/\/)[^:\s]+:[^@\s]+@/g, `$1${REDACTED}@`],
  [/Bearer\s+\S+/g, `Bearer ${REDACTED}`],
];

function redact(input: string, knownSecrets: readonly string[] | undefined): string {
  let out = input;
  const secrets = [...new Set((knownSecrets ?? []).filter((s) => s.length > 0))].sort(
    (a, b) => b.length - a.length,
  );
  for (const secret of secrets) out = out.split(secret).join(REDACTED);
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

/**
 * Redacts one output line: exact matches of every known secret (longest first), then the
 * credential patterns (AWS keys, `secret|password|token=…`, Postgres URL credentials, bearer tokens).
 *
 * @see docs/specs/TERRAFORM_EXECUTION.md#7-process-execution-terraform-runner
 */
export function sanitizeLine(line: string, knownSecrets?: string[]): string {
  return redact(line, knownSecrets);
}

/**
 * Redacts free text like {@link sanitizeLine}, then truncates to `maxLength` characters (including
 * the `…[truncated]` marker) when `maxLength` is given.
 */
export function sanitizeText(input: string, opts?: { knownSecrets?: string[]; maxLength?: number }): string {
  const redacted = redact(input, opts?.knownSecrets);
  const max = opts?.maxLength;
  if (max === undefined || redacted.length <= max) return redacted;
  const keep = Math.max(0, max - TRUNCATED_SUFFIX.length);
  return `${redacted.slice(0, keep)}${TRUNCATED_SUFFIX}`;
}
