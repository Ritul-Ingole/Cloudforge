import { describe, expect, it } from 'vitest';
import {
  MAX_LINES_PER_ATTEMPT,
  MAX_LINE_CHARS,
  MAX_PARTIAL_CHARS,
  createLineBudget,
  createLineStream,
  createSecretRedactor,
} from '../../src/terraform/sanitize-stream.js';

describe('Terraform output sanitizing', () => {
  it('T-TF-01 redacts exact secret values, longest first, as plain strings', () => {
    const redact = createSecretRedactor(['abc', 'abcdef', 'a.*b+']);
    expect(redact('abcdef and abc')).toBe('[REDACTED] and [REDACTED]');
    // The value is literal text, so regex characters do not match other text.
    expect(redact('a.*b+ and aXb')).toBe('[REDACTED] and aXb');
  });

  it('T-TF-01 skips empty secret values', () => {
    expect(createSecretRedactor([''])('plain text')).toBe('plain text');
  });

  it('T-TF-01 redacts AWS keys, password, token, postgres URLs and bearer tokens', () => {
    const redact = createSecretRedactor([]);
    expect(redact('key AKIAIOSFODNN7EXAMPLE used')).toBe('key [REDACTED] used');
    // Built at runtime so the source never holds a literal that secret scanning flags. Test fixture only.
    const tempKeyId = 'ASIA' + 'IOSFODNN7EXAMPLE';
    expect(redact(tempKeyId)).toBe('[REDACTED]');
    expect(redact('db password=hunter2 ok')).toBe('db password=[REDACTED] ok');
    expect(redact('TOKEN=abc123')).toBe('TOKEN=[REDACTED]');
    expect(redact('postgres://app:s3cret@db:5432/x')).toBe('postgres://[REDACTED]@db:5432/x');
    expect(redact('postgresql://u:p@h/x')).toBe('postgresql://[REDACTED]@h/x');
    expect(redact('Authorization: Bearer abc.def')).toBe('Authorization: Bearer [REDACTED]');
  });

  it('T-TF-01 splits lines on newline, drops CR, and cuts lines at 2,000 characters', () => {
    const out: string[] = [];
    const stream = createLineStream(createSecretRedactor([]), createLineBudget(), (line) => out.push(line));
    stream.push('ab\r\ncd');
    stream.push('ef\n');
    stream.push('x'.repeat(MAX_LINE_CHARS + 50) + '\n');
    stream.end();
    expect(out[0]).toBe('ab');
    expect(out[1]).toBe('cdef');
    expect(out[2]).toHaveLength(MAX_LINE_CHARS);
  });

  it('T-TF-01 emits a line that never ends in pieces so memory stays bounded', () => {
    const out: string[] = [];
    const stream = createLineStream(createSecretRedactor([]), createLineBudget(), (line) => out.push(line));
    stream.push('y'.repeat(MAX_PARTIAL_CHARS + 5));
    expect(out).toHaveLength(1);
    stream.end();
    expect(out).toHaveLength(2);
    expect(out[1]).toHaveLength(5);
  });

  it('T-TF-01 stops after 5,000 lines and sends one notice', () => {
    const out: string[] = [];
    const budget = createLineBudget();
    const stream = createLineStream(createSecretRedactor([]), budget, (line) => out.push(line));
    stream.push('line\n'.repeat(MAX_LINES_PER_ATTEMPT + 20));
    stream.end();
    expect(out).toHaveLength(MAX_LINES_PER_ATTEMPT + 1);
    expect(out[out.length - 1]).toBe(`[output truncated after ${String(MAX_LINES_PER_ATTEMPT)} lines]`);
  });

  it('T-TF-01 gives the observer every redacted line, even after the cap', () => {
    const seen: string[] = [];
    const budget = createLineBudget();
    budget.truncated = true;
    const stream = createLineStream(
      createSecretRedactor(['hunter2']),
      budget,
      () => undefined,
      (line) => seen.push(line),
    );
    stream.push('password hunter2\n');
    expect(seen).toEqual(['password [REDACTED]']);
  });
});
