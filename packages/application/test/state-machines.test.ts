import {
  APPROVAL_STATUSES,
  ENVIRONMENT_STATUSES,
  OPERATION_STATUSES,
  PLAN_STATUSES,
} from '@cloudforge/contracts';
import { isAppError } from '@cloudforge/core';
import { describe, expect, it } from 'vitest';
import { STATUS_LABELS } from '../src/domain/labels.js';
import {
  APPROVAL_TRANSITIONS,
  ENVIRONMENT_TRANSITIONS,
  OPERATION_MAX_ATTEMPTS,
  OPERATION_TRANSITIONS,
  PLAN_TRANSITIONS,
  TERMINAL_APPROVAL_STATUSES,
  TERMINAL_ENVIRONMENT_STATUSES,
  TERMINAL_OPERATION_STATUSES,
  TERMINAL_PLAN_STATUSES,
  assertTransition,
} from '../src/domain/state-machines.js';

type Kind = 'environment' | 'plan' | 'approval' | 'operation';

// A hand-written copy of docs/specs/STATE_MACHINES.md sections 1 to 4 ("from>to", "-" is creation).
const DOCUMENTED: Record<Kind, string[]> = {
  environment: [
    '->pending',
    'pending>provisioning',
    'pending>deleted',
    'pending>deleting',
    'provisioning>ready',
    'provisioning>failed',
    'provisioning>needs_intervention',
    'ready>updating',
    'degraded>updating',
    'failed>provisioning',
    'failed>updating',
    'updating>ready',
    'updating>failed',
    'updating>needs_intervention',
    'ready>degraded',
    'degraded>ready',
    'ready>deleting',
    'degraded>deleting',
    'failed>deleting',
    'needs_intervention>deleting',
    'needs_intervention>ready',
    'needs_intervention>failed',
    'deleting>deleted',
    'deleting>needs_intervention',
  ],
  plan: [
    '->rejected',
    '->compiled',
    'compiled>preparing',
    'preparing>awaiting_approval',
    'preparing>failed',
    'preparing>cancelled',
    'awaiting_approval>approved',
    'approved>awaiting_approval',
    'approved>applying',
    'applying>applied',
    'applying>failed',
    'compiled>superseded',
    'preparing>superseded',
    'awaiting_approval>superseded',
    'approved>superseded',
    'awaiting_approval>expired',
    'approved>expired',
    'compiled>cancelled',
    'awaiting_approval>cancelled',
  ],
  approval: ['->active', 'active>consumed', 'active>expired', 'active>revoked', 'active>invalidated'],
  operation: [
    '->queued',
    'queued>running',
    'queued>cancelled',
    'running>succeeded',
    'running>failed',
    'running>retry_wait',
    'running>outcome_unknown',
    'running>cancel_requested',
    'running>queued',
    'cancel_requested>cancelled',
    'cancel_requested>succeeded',
    'cancel_requested>failed',
    'cancel_requested>outcome_unknown',
    'retry_wait>queued',
    'retry_wait>cancelled',
  ],
};

const STATUSES: Record<Kind, readonly string[]> = {
  environment: ENVIRONMENT_STATUSES,
  plan: PLAN_STATUSES,
  approval: APPROVAL_STATUSES,
  operation: OPERATION_STATUSES,
};

const TABLES: Record<Kind, readonly { from: string | null; to: string }[]> = {
  environment: ENVIRONMENT_TRANSITIONS,
  plan: PLAN_TRANSITIONS,
  approval: APPROVAL_TRANSITIONS,
  operation: OPERATION_TRANSITIONS,
};

const key = (from: string | null, to: string): string => `${from ?? ''}>${to}`.replace(/^>/, '->');
const sorted = (xs: string[]): string[] => [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

function throwsInternal(kind: Kind, from: string | null, to: string): boolean {
  try {
    assertTransition(kind, from, to);
    return false;
  } catch (e) {
    return isAppError(e) && e.code === 'INTERNAL';
  }
}

describe('state machine tables', () => {
  for (const kind of Object.keys(TABLES) as Kind[]) {
    it(`${kind} table equals the documented table`, () => {
      expect(sorted(TABLES[kind].map((t) => key(t.from, t.to)))).toEqual(sorted(DOCUMENTED[kind]));
    });

    it(`T-LIFE-01 every ${kind} transition is allowed and every other pair throws (full cross product)`, () => {
      const allowed = new Set(DOCUMENTED[kind]);
      const sources: (string | null)[] = [null, ...STATUSES[kind]];
      let checked = 0;
      for (const from of sources) {
        for (const to of STATUSES[kind]) {
          const expected = allowed.has(key(from, to));
          expect(throwsInternal(kind, from, to), `${kind} ${String(from)} -> ${to}`).toBe(!expected);
          checked += 1;
        }
      }
      expect(checked).toBe((STATUSES[kind].length + 1) * STATUSES[kind].length);
    });

    it(`${kind} terminal statuses have no outgoing transition and others have one`, () => {
      const terminal: readonly string[] = {
        environment: TERMINAL_ENVIRONMENT_STATUSES,
        plan: TERMINAL_PLAN_STATUSES,
        approval: TERMINAL_APPROVAL_STATUSES,
        operation: TERMINAL_OPERATION_STATUSES,
      }[kind];
      for (const status of STATUSES[kind]) {
        const outgoing = TABLES[kind].some((t) => t.from === status);
        expect(outgoing, `${kind} ${status}`).toBe(!terminal.includes(status));
      }
    });
  }

  it('assertTransition puts kind, from and to in the error details', () => {
    try {
      assertTransition('plan', 'applied', 'compiled');
      expect.unreachable();
    } catch (e) {
      expect(isAppError(e) && e.code).toBe('INTERNAL');
      expect(isAppError(e) && e.details[0]?.meta).toEqual({ kind: 'plan', from: 'applied', to: 'compiled' });
    }
  });

  it('keeps max attempts in one table', () => {
    expect(OPERATION_MAX_ATTEMPTS).toEqual({ analyze: 3, apply: 3, destroy: 4, prepare: 3, reconcile: 3 });
  });

  it('has a label for every environment status', () => {
    expect(sorted(Object.keys(STATUS_LABELS))).toEqual(sorted([...ENVIRONMENT_STATUSES]));
    expect(STATUS_LABELS.needs_intervention).toEqual({ label: 'Needs intervention', tone: 'danger' });
  });
});
