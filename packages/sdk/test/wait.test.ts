import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CloudForgeApiError } from '../src/errors.js';
import { TERMINAL_OPERATION_STATUSES, pollUntilTerminal } from '../src/wait.js';

const doc = JSON.parse(
  readFileSync(new URL('../../../apps/api/openapi/openapi.json', import.meta.url), 'utf8'),
) as { components: { schemas: { OperationDto: { properties: { status: { enum: string[] } } } } } };
const ALL = doc.components.schemas.OperationDto.properties.status.enum;
const NON_TERMINAL = ['queued', 'running', 'retry_wait', 'cancel_requested'];

const op = (status: string) => ({ id: 'op-1', status });

describe('waitForTerminal statuses', () => {
  it('the terminal list is the OperationDto status enum minus the four active statuses', () => {
    expect([...TERMINAL_OPERATION_STATUSES].sort()).toEqual(
      ALL.filter((s) => !NON_TERMINAL.includes(s)).sort(),
    );
    expect([...TERMINAL_OPERATION_STATUSES].sort()).toEqual(
      ['cancelled', 'failed', 'outcome_unknown', 'succeeded'].sort(),
    );
  });

  for (const status of ['succeeded', 'failed', 'cancelled', 'outcome_unknown']) {
    it(`returns at once for ${status}`, async () => {
      let calls = 0;
      const got = await pollUntilTerminal(() => {
        calls += 1;
        return Promise.resolve(op(status));
      });
      expect(got.status).toBe(status);
      expect(calls).toBe(1);
    });
  }

  for (const status of NON_TERMINAL) {
    it(`keeps polling while ${status} and times out with CLIENT_TIMEOUT`, async () => {
      const err = await pollUntilTerminal(() => Promise.resolve(op(status)), {
        pollMs: 5,
        timeoutMs: 40,
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CloudForgeApiError);
      expect(err).toMatchObject({ status: 0, code: 'CLIENT_TIMEOUT' });
    });
  }

  it('polls through active statuses until a terminal one', async () => {
    const script = ['queued', 'running', 'retry_wait', 'cancel_requested', 'cancelled'];
    let i = 0;
    const got = await pollUntilTerminal(() => Promise.resolve(op(script[i++] ?? 'failed')), {
      pollMs: 1,
      timeoutMs: 2000,
    });
    expect(got.status).toBe('cancelled');
    expect(i).toBe(5);
  });
});
