import { MESSAGES, list, render } from '../messages.js';
import { fail, pass } from '../rule-helpers.js';
import type { SpecRule } from '../types.js';

/** The last segment of a JSON pointer, unescaped per RFC 6901 (`~1` first, then `~0`). */
function lastSegment(pointer: string | undefined): string {
  if (pointer === undefined) return '(unknown)';
  const segment = pointer.slice(pointer.lastIndexOf('/') + 1);
  return segment.replaceAll('~1', '/').replaceAll('~0', '~');
}

export const pSecretLiteral: SpecRule = {
  id: 'P-SECRET-LITERAL',
  severity: 'warn',
  evaluate({ specWarnings }) {
    const found = specWarnings.filter((w) => w.code === 'spec.secret_literal_suspected');
    const first = found[0];
    if (first === undefined) return pass();
    const message = render(MESSAGES['P-SECRET-LITERAL'], {
      keys: list(found.map((w) => lastSegment(w.path))),
    });
    return fail(message, first.path);
  },
};
