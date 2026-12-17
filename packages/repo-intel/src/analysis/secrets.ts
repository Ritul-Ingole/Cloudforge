/** Env variable names that make any non-empty literal value secret-like. */
export const SECRET_NAME_PATTERN = /(SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|ACCESS_KEY)/i;

const CREDENTIAL_SHAPES: readonly RegExp[] = [
  /^AKIA[0-9A-Z]{16}$/,
  /^gh[pousr]_[A-Za-z0-9]{36,}$/,
  /^-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

/**
 * Length in characters (Unicode code points) and number of character classes present in `value`.
 * The classes are: lowercase ASCII letters, uppercase ASCII letters, ASCII digits, and "other"
 * (every remaining character).
 */
function measure(value: string): { length: number; classes: number } {
  let length = 0;
  let lower = false;
  let upper = false;
  let digit = false;
  let other = false;
  for (const ch of value) {
    length += 1;
    if (ch >= 'a' && ch <= 'z') lower = true;
    else if (ch >= 'A' && ch <= 'Z') upper = true;
    else if (ch >= '0' && ch <= '9') digit = true;
    else other = true;
  }
  return { length, classes: Number(lower) + Number(upper) + Number(digit) + Number(other) };
}

/**
 * True when a literal env value must not be stored: the name looks like a secret and the value is
 * non-empty, or the value has a known credential shape, or it is at least 32 characters long with
 * at least three character classes.
 *
 * @see docs/specs/REPO_INTELLIGENCE.md#6-analysis-result
 */
export function isSecretLike(name: string, value: string): boolean {
  if (value !== '' && SECRET_NAME_PATTERN.test(name)) return true;
  if (CREDENTIAL_SHAPES.some((shape) => shape.test(value))) return true;
  const { length, classes } = measure(value);
  return length >= 32 && classes >= 3;
}
