import { describe, expect, it } from 'vitest';
import {
  MAX_LOG_BYTES,
  buildDiagnosisInput,
  estimateDiagnosisTokens,
  evidenceIdsOf,
  fitDiagnosisInput,
  serializeDiagnosisInput,
} from '../../src/index.js';
import type { DiagnosisLogLine } from '../../src/index.js';

const operation = {
  type: 'apply',
  phase: 'verify_health',
  failureCode: 'HEALTH_CHECK_FAILED',
  failureClass: 'non_retryable',
};

const line = (seq: number, message: string, level: DiagnosisLogLine['level'] = 'info'): DiagnosisLogLine => ({
  seq,
  level,
  phase: 'verify_health',
  message,
});

function build(logLines: DiagnosisLogLine[], over: Partial<Parameters<typeof buildDiagnosisInput>[0]> = {}) {
  return buildDiagnosisInput({
    operation,
    attempt: 1,
    targetKind: 'local_docker',
    plan: null,
    health: [],
    logLines,
    ...over,
  });
}

describe('buildDiagnosisInput', () => {
  it('T-AI-06 removes lines that mention a password, secret, token or authorization', () => {
    const input = build([
      line(1, 'connecting with password=hunter2'),
      line(2, 'the Secret value is 1234'),
      line(3, 'refresh token abc.def.ghi issued'),
      line(4, 'Authorization: Basic dXNlcjpwYXNz'),
      line(5, 'api: connection refused 127.0.0.1:49162', 'warn'),
    ]);
    expect(input.logs.map((l) => l.id)).toEqual(['L5']);
    expect(serializeDiagnosisInput(input)).not.toMatch(/hunter2|1234|abc\.def|dXNlcjpwYXNz/);
  });

  it('T-AI-06 redacts credentials inside a line that is kept', () => {
    const input = build([
      line(1, 'db url postgres://u:p@h:5432/app is down'),
      line(2, 'key AKIAABCDEFGHIJKLMNOP rejected'),
    ]);
    expect(input.logs[0]?.text).toBe('db url postgres://[REDACTED]@h:5432/app is down');
    expect(input.logs[1]?.text).toBe('key [REDACTED] rejected');
    expect(serializeDiagnosisInput(input)).not.toContain('u:p@h');
  });

  it('keeps only the last 200 lines and numbers them L<seq>', () => {
    // Short lines without a phase, so the 12 KiB cap is not reached and only the 200-line cap applies.
    const lines = Array.from({ length: 250 }, (_, i) => ({
      seq: i + 1,
      level: 'info' as const,
      phase: null,
      message: `l${String(i + 1)}`,
    }));
    const input = build(lines);
    expect(input.logs).toHaveLength(200);
    expect(input.logs[0]?.id).toBe('L51');
    expect(input.logs.at(-1)?.id).toBe('L250');
  });

  it('truncates a line to 300 characters', () => {
    const input = build([line(1, 'x'.repeat(2000))]);
    const text = input.logs[0]?.text ?? '';
    expect(text).toHaveLength(300);
    expect(text.endsWith('…[truncated]')).toBe(true);
  });

  it('caps the logs at 12 KiB and drops the oldest lines first', () => {
    const lines = Array.from({ length: 200 }, (_, i) => line(i + 1, `${'y'.repeat(280)} ${String(i + 1)}`));
    const input = build(lines);
    expect(new TextEncoder().encode(JSON.stringify(input.logs)).length).toBeLessThanOrEqual(MAX_LOG_BYTES);
    expect(input.logs.length).toBeLessThan(200);
    expect(input.logs.at(-1)?.id).toBe('L200');
    const first = Number((input.logs[0]?.id ?? 'L0').slice(1));
    expect(input.logs.map((l) => l.id)).toEqual(
      Array.from({ length: 200 - first + 1 }, (_, i) => `L${String(first + i)}`),
    );
  });

  it('serializes with a fixed key order, so the same data gives the same text', () => {
    const input = build([line(1, 'hello', 'warn')], {
      plan: {
        components: [{ name: 'api', type: 'container-service', port: 8080, expose: 'internal', size: 'xs' }],
        changeCounts: { create: 4 },
      },
    });
    expect(serializeDiagnosisInput(input)).toBe(
      '{"operation":{"type":"apply","phase":"verify_health","failureCode":"HEALTH_CHECK_FAILED","failureClass":"non_retryable","attempt":1},' +
        '"target":{"kind":"local_docker"},' +
        '"plan":{"components":[{"name":"api","type":"container-service","port":8080,"expose":"internal","size":"xs"}],"changeCounts":{"create":4}},' +
        '"health":[],' +
        '"logs":[{"id":"L1","phase":"verify_health","level":"warn","text":"hello"}]}',
    );
  });

  it('copies only the listed fields: extra fields on the plan or the operation never reach the input', () => {
    const input = build([], {
      operation: { ...operation, secretNote: 'do not send' } as typeof operation,
      plan: {
        components: [
          { name: 'api', type: 'c', port: 1, expose: 'internal', size: 'xs', env: { A: 'b' } } as never,
        ],
        changeCounts: {},
      },
    });
    expect(serializeDiagnosisInput(input)).not.toMatch(/secretNote|do not send|"env"/);
  });
});

describe('fitDiagnosisInput', () => {
  const many = Array.from({ length: 200 }, (_, i) => line(i + 1, `${'z'.repeat(40)} ${String(i + 1)}`));

  it('returns the input unchanged when it fits', () => {
    const input = build(many.slice(0, 5));
    expect(fitDiagnosisInput(input)).toBe(input);
  });

  it('drops the oldest log lines until the estimate fits the budget', () => {
    const input = build(many);
    const budget = estimateDiagnosisTokens(input) - 100;
    const fitted = fitDiagnosisInput(input, budget);
    expect(fitted).not.toBeNull();
    expect(estimateDiagnosisTokens(fitted ?? input)).toBeLessThanOrEqual(budget);
    expect(fitted?.logs.length).toBeLessThan(input.logs.length);
    expect(fitted?.logs.at(-1)?.id).toBe('L200');
  });

  it('returns null when the input does not fit even without log lines', () => {
    expect(fitDiagnosisInput(build(many), 10)).toBeNull();
  });
});

describe('evidenceIdsOf', () => {
  const input = build([line(7, 'a', 'error')], {
    plan: {
      components: [{ name: 'api', type: 'container-service', port: 8080, expose: 'internal', size: 'xs' }],
      changeCounts: { create: 4 },
    },
  });
  const ids = evidenceIdsOf(input);

  it('accepts the log lines of the input and the dotted paths that exist', () => {
    expect(ids.has('L7')).toBe(true);
    expect(ids.has('F:operation.failureCode')).toBe(true);
    expect(ids.has('F:operation')).toBe(true);
    expect(ids.has('F:target.kind')).toBe(true);
    expect(ids.has('F:plan.changeCounts.create')).toBe(true);
    expect(ids.has('F:plan.components')).toBe(true);
  });

  it('rejects a path that does not exist, a log line that is not there, and any array index', () => {
    expect(ids.has('F:operation.secret')).toBe(false);
    expect(ids.has('L8')).toBe(false);
    expect(ids.has('F:plan.components.0')).toBe(false);
    expect(ids.has('F:plan.components.0.name')).toBe(false);
    expect(ids.has('F:logs.0')).toBe(false);
  });
});
