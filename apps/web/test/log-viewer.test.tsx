import type { LogLineDto, OperationDto } from '@cloudforge/contracts';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LOG_PAGE,
  LOG_POLL_MS,
  LogViewer,
  MAX_RENDERED_LINES,
  appendLines,
  prependLines,
} from '../src/components/domain/LogViewer';
import { useState } from 'react';
import { base, makeOperation, uuid } from './projects-fixtures';
import { renderAs } from './settings-fixtures';
import type { Call } from './test-utils';
import { resetNavigation } from './navigation-mock';

vi.mock('next/navigation', () => import('./navigation-mock'));

beforeEach(() => {
  resetNavigation();
});

const OP_ID = uuid(920);
const line = (seq: number, over: Partial<LogLineDto> = {}): LogLineDto => ({
  seq,
  ts: '2027-01-05T10:22:31.123Z',
  level: 'info',
  phase: 'provision',
  attempt: 1,
  message: `line ${String(seq)}`,
  ...over,
});
const lines = (from: number, to: number, over: Partial<LogLineDto> = {}) =>
  Array.from({ length: to - from + 1 }, (_, i) => line(from + i, over));

const op = (over: Partial<OperationDto> = {}) =>
  makeOperation({ id: OP_ID, type: 'apply', status: 'succeeded', phase: 'finalize', ...over });

/** A log server over `all`: honours afterSeq, limit and attempt like the API. */
function server(all: () => LogLineDto[]) {
  return (call: Call) => {
    const params = new URLSearchParams(call.search);
    const after = Number(params.get('afterSeq') ?? '0');
    const limit = Number(params.get('limit') ?? '200');
    const attempt = params.get('attempt');
    const items = all()
      .filter((l) => l.seq > after && (attempt === null || l.attempt === Number(attempt)))
      .slice(0, limit);
    const last = items[items.length - 1];
    return { body: { items, nextAfterSeq: last === undefined ? null : last.seq } };
  };
}

function show(operation: OperationDto, all: () => LogLineDto[]) {
  return renderAs('developer', <LogViewer operation={operation} />, {
    [`GET ${base}/operations/${OP_ID}/logs`]: server(all),
  });
}

const logBox = () => screen.getByRole('log', { name: 'Operation logs' });
const rendered = () => logBox().querySelectorAll('[data-level]').length;
const logCalls = (calls: Call[]) => calls.filter((c) => c.path.endsWith('/logs'));

afterEach(() => {
  vi.useRealTimers();
});

describe('appendLines and prependLines', () => {
  it('appends only newer lines and keeps the newest 5,000', () => {
    expect(appendLines(lines(1, 3), lines(2, 5)).map((l) => l.seq)).toEqual([1, 2, 3, 4, 5]);
    const big = appendLines(
      lines(1, MAX_RENDERED_LINES),
      lines(MAX_RENDERED_LINES + 1, MAX_RENDERED_LINES + 10),
    );
    expect(big).toHaveLength(MAX_RENDERED_LINES);
    expect(big[0]?.seq).toBe(11);
    const same = lines(1, 2);
    expect(appendLines(same, lines(1, 2))).toBe(same);
  });

  it('prepends only older lines and keeps the oldest 5,000, saying the newest were cut', () => {
    expect(prependLines(lines(5, 6), lines(1, 6))).toEqual({ lines: lines(1, 6), cutTail: false });
    const cut = prependLines(lines(11, MAX_RENDERED_LINES + 10), lines(1, 10));
    expect(cut.cutTail).toBe(true);
    expect(cut.lines).toHaveLength(MAX_RENDERED_LINES);
    expect(cut.lines[0]?.seq).toBe(1);
  });
});

describe('LogViewer', () => {
  it('is a log region that never announces lines, shows text only, and names each line level in text', async () => {
    show(op(), () => [line(1, { level: 'error', message: '<b>boom</b>' }), line(2)]);
    await waitFor(() => {
      expect(rendered()).toBe(2);
    });
    expect(logBox().getAttribute('aria-live')).toBe('off');
    expect(logBox().getAttribute('tabindex')).toBe('0');
    expect(logBox().querySelector('b')).toBeNull();
    expect(logBox().textContent).toContain('[error]');
    expect(logBox().textContent).toContain('<b>boom</b>');
  });

  it('reads a long log in pages of 500 and never renders more than 5,000 lines', async () => {
    const all = lines(1, 6200);
    const { calls } = show(op(), () => all);
    await waitFor(() => {
      expect(rendered()).toBe(MAX_RENDERED_LINES);
    });
    const firstShown = logBox().querySelector('[data-level]')?.textContent ?? '';
    expect(firstShown).toContain('line 1201');
    expect(
      logCalls(calls).every((c) => new URLSearchParams(c.search).get('limit') === String(LOG_PAGE)),
    ).toBe(true);
    expect(screen.getByText(/at most 5000 are kept/)).toBeTruthy();
  });

  it('polls every 2 s while the operation runs and stops once it is terminal', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let all = lines(1, 2);
    function Switchable() {
      const [status, setStatus] = useState<OperationDto['status']>('running');
      return (
        <>
          <button
            onClick={() => {
              setStatus('succeeded');
            }}
          >
            finish
          </button>
          <LogViewer operation={op({ status, phase: 'provision' })} />
        </>
      );
    }
    const view = renderAs('developer', <Switchable />, {
      [`GET ${base}/operations/${OP_ID}/logs`]: server(() => all),
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(rendered()).toBe(2);
    all = lines(1, 5);
    const before = logCalls(view.calls).length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOG_POLL_MS);
    });
    expect(logCalls(view.calls).length).toBe(before + 1);
    expect(rendered()).toBe(5);
    const afterSeq = new URLSearchParams(logCalls(view.calls).at(-1)?.search).get('afterSeq');
    expect(afterSeq).toBe('2');

    await userEvent.click(screen.getByRole('button', { name: 'finish' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOG_POLL_MS * 5);
    });
    const settled = logCalls(view.calls).length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOG_POLL_MS * 5);
    });
    expect(logCalls(view.calls).length).toBe(settled);
  });

  it('filters by level', async () => {
    show(op(), () => [
      line(1, { level: 'debug' }),
      line(2, { level: 'info' }),
      line(3, { level: 'warn' }),
      line(4, { level: 'error' }),
    ]);
    await waitFor(() => {
      expect(rendered()).toBe(4);
    });
    await userEvent.selectOptions(screen.getByLabelText('Level'), 'warn');
    expect(rendered()).toBe(2);
    await userEvent.selectOptions(screen.getByLabelText('Level'), 'error');
    expect(rendered()).toBe(1);
  });

  it('reads one attempt when an attempt is chosen', async () => {
    const all = [...lines(1, 2, { attempt: 1 }), ...lines(3, 4, { attempt: 2 })];
    const { calls } = show(op({ attemptCount: 2 }), () => all);
    await waitFor(() => {
      expect(rendered()).toBe(4);
    });
    expect(
      within(screen.getByLabelText('Attempt'))
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['All attempts', 'Attempt 1', 'Attempt 2']);
    await userEvent.selectOptions(screen.getByLabelText('Attempt'), '2');
    await waitFor(() => {
      expect(rendered()).toBe(2);
    });
    expect(new URLSearchParams(logCalls(calls).at(-1)?.search).get('attempt')).toBe('2');
  });

  it('follows new lines by scrolling to the end, and stops when follow is off', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let all = lines(1, 3);
    show(op({ status: 'running', phase: 'provision' }), () => all);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    const box = logBox();
    Object.defineProperty(box, 'scrollHeight', { configurable: true, get: () => 1000 });
    all = lines(1, 4);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOG_POLL_MS);
    });
    expect(box.scrollTop).toBe(1000);
    await userEvent.click(screen.getByRole('checkbox', { name: 'Follow new lines' }));
    box.scrollTop = 10;
    Object.defineProperty(box, 'scrollHeight', { configurable: true, get: () => 2000 });
    all = lines(1, 5);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOG_POLL_MS);
    });
    expect(rendered()).toBe(5);
    expect(box.scrollTop).toBe(10);
  });

  it('loads earlier lines in front of the window', async () => {
    const all = lines(1, 5600);
    const { calls } = show(op(), () => all);
    await waitFor(() => {
      expect(rendered()).toBe(MAX_RENDERED_LINES);
    });
    await userEvent.click(screen.getByRole('button', { name: 'Load earlier' }));
    await waitFor(() => {
      expect(logBox().querySelector('[data-level]')?.textContent).toContain('line 101');
    });
    expect(rendered()).toBe(MAX_RENDERED_LINES);
    expect(new URLSearchParams(logCalls(calls).at(-1)?.search).get('afterSeq')).toBe('100');
    expect(screen.getByRole('checkbox', { name: 'Follow new lines' }).getAttribute('aria-checked')).toBe(
      'false',
    );
    expect(screen.getByRole('button', { name: 'Jump to the latest lines' })).toBeTruthy();
  });

  it('says when there are no lines', async () => {
    show(op(), () => []);
    expect(await screen.findByText('This operation wrote no log lines.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Load earlier' })).toBeNull();
  });
});
