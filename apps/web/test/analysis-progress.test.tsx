import { act, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AnalysisProgress } from '../src/components/domain/AnalysisProgress';
import { resetNavigation } from './navigation-mock';
import { ANALYSIS_ID, OPERATION_ID, PROJECT_ID, base, makeOperation } from './projects-fixtures';
import { renderAs } from './settings-fixtures';

vi.mock('next/navigation', () => import('./navigation-mock'));

beforeEach(() => {
  resetNavigation();
  vi.useFakeTimers({ shouldAdvanceTime: true });
});
afterEach(() => {
  vi.useRealTimers();
});

const operationCalls = (calls: { method: string; path: string }[]) =>
  calls.filter((c) => c.method === 'GET' && c.path === `${base}/operations/${OPERATION_ID}`).length;

function mount(statuses: ('queued' | 'running' | 'succeeded' | 'failed')[], onSucceeded = vi.fn()) {
  let index = 0;
  const view = renderAs(
    'developer',
    <AnalysisProgress
      operationId={OPERATION_ID}
      analysisId={ANALYSIS_ID}
      projectId={PROJECT_ID}
      onSucceeded={onSucceeded}
    />,
    {
      [`GET ${base}/operations/${OPERATION_ID}`]: () => {
        const status = statuses[Math.min(index, statuses.length - 1)] ?? 'running';
        index += 1;
        return {
          body: makeOperation({
            status,
            finishedAt: status === 'succeeded' ? '2027-01-05T10:23:00.000Z' : null,
          }),
        };
      },
    },
  );
  return { ...view, onSucceeded };
}

describe('AnalysisProgress', () => {
  it('polls the operation every 2 seconds until it reaches a terminal status, then stops', async () => {
    const { calls, onSucceeded } = mount(['queued', 'running', 'succeeded']);
    expect(await screen.findByText('Analysis requested.')).toBeTruthy();
    expect(operationCalls(calls)).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1900);
    });
    expect(operationCalls(calls)).toBe(1); // not before 2 s
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(operationCalls(calls)).toBe(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(operationCalls(calls)).toBe(3);
    expect(await screen.findByText('Analysis finished.')).toBeTruthy();
    expect(onSucceeded).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(operationCalls(calls)).toBe(3); // stopped
    expect(onSucceeded).toHaveBeenCalledTimes(1);
  });

  it('stops polling on a failed operation too', async () => {
    const { calls, onSucceeded } = mount(['running', 'failed']);
    await screen.findByText('Analysis requested.');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    expect(await screen.findByText('The analysis did not finish')).toBeTruthy();
    const after = operationCalls(calls);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(operationCalls(calls)).toBe(after);
    expect(onSucceeded).not.toHaveBeenCalled();
  });

  it('stops polling when it unmounts', async () => {
    const { calls, unmount } = mount(['running']);
    await screen.findByText('Analysis requested.');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    const before = operationCalls(calls);
    expect(before).toBeGreaterThanOrEqual(2);
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(operationCalls(calls)).toBe(before);
  });
});
