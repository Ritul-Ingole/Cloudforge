'use client';

import { TERMINAL_OPERATION_STATUSES } from '@cloudforge/contracts';
import type { LogLineDto, OperationDto } from '@cloudforge/contracts';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useApi } from '../../lib/api';
import { useOrg } from '../../lib/org-context';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/Checkbox';
import { Select } from '../ui/select';

/** Never more lines in the page than this (FRONTEND.md section 5). */
export const MAX_RENDERED_LINES = 5000;
/** The API returns at most this many lines per request. */
export const LOG_PAGE = 500;
export const LOG_POLL_MS = 2000;
/** A safety stop for the first read of a very long log: 200 requests of 500 lines. */
const MAX_PAGES_PER_READ = 200;

const LEVELS = ['debug', 'info', 'warn', 'error'] as const;
type Level = (typeof LEVELS)[number];
const LEVEL_LABEL: Record<Level, string> = {
  debug: 'All levels',
  info: 'Info and above',
  warn: 'Warnings and errors',
  error: 'Errors only',
};

const isTerminal = (status: OperationDto['status']): boolean =>
  (TERMINAL_OPERATION_STATUSES as readonly string[]).includes(status);

/** Adds new lines after the old ones, skips what is already there and keeps the newest `MAX_RENDERED_LINES`. */
export function appendLines(current: LogLineDto[], items: LogLineDto[]): LogLineDto[] {
  const last = current[current.length - 1]?.seq ?? 0;
  const fresh = items.filter((line) => line.seq > last);
  if (fresh.length === 0) return current;
  const all = [...current, ...fresh];
  return all.length > MAX_RENDERED_LINES ? all.slice(all.length - MAX_RENDERED_LINES) : all;
}

/** Puts earlier lines in front and keeps the oldest `MAX_RENDERED_LINES`; says whether newer lines were cut off. */
export function prependLines(
  current: LogLineDto[],
  earlier: LogLineDto[],
): { lines: LogLineDto[]; cutTail: boolean } {
  const first = current[0]?.seq ?? Number.POSITIVE_INFINITY;
  const fresh = earlier.filter((line) => line.seq < first);
  const all = [...fresh, ...current];
  return all.length > MAX_RENDERED_LINES
    ? { lines: all.slice(0, MAX_RENDERED_LINES), cutTail: true }
    : { lines: all, cutTail: false };
}

const levelRank = (level: Level) => LEVELS.indexOf(level);

function LogStream({
  operation,
  attempt,
  minLevel,
  follow,
  onFollow,
  onJumpToLatest,
}: {
  operation: OperationDto;
  attempt: number | null;
  minLevel: Level;
  follow: boolean;
  onFollow: (follow: boolean) => void;
  onJumpToLatest: () => void;
}) {
  const org = useOrg();
  const api = useApi();
  const [lines, setLines] = useState<LogLineDto[]>([]);
  const [cutTail, setCutTail] = useState(false);
  const [failed, setFailed] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const after = useRef(0);
  const cut = useRef(false);
  const box = useRef<HTMLDivElement>(null);
  const terminal = isTerminal(operation.status);
  const orgId = org.orgId;
  const operationId = operation.id;
  const client = api.client;

  const read = useCallback(
    async (afterSeq: number): Promise<LogLineDto[]> => {
      const out: LogLineDto[] = [];
      let cursor = afterSeq;
      for (let page = 0; page < MAX_PAGES_PER_READ; page += 1) {
        const result = await client.getOperationLogs(orgId, operationId, {
          afterSeq: cursor,
          limit: LOG_PAGE,
          ...(attempt === null ? {} : { attempt }),
        });
        out.push(...result.items);
        const last = result.items[result.items.length - 1];
        if (last === undefined || result.items.length < LOG_PAGE) break;
        cursor = last.seq;
      }
      return out;
    },
    [client, orgId, operationId, attempt],
  );

  // Read what is there, then poll every 2 s while the operation is not terminal. When it turns terminal the
  // effect runs once more (one last read) and stops.
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = async () => {
      try {
        const items = await read(after.current);
        if (cancelled) return;
        setFailed(false);
        const last = items[items.length - 1];
        if (last !== undefined) {
          // After "Load earlier" cut the newest lines the window is no longer at the end: do not append.
          if (!cut.current) {
            after.current = last.seq;
            setLines((current) => appendLines(current, items));
          }
        }
      } catch {
        if (!cancelled) setFailed(true);
      }
      if (!cancelled && !terminal) timer = setTimeout(() => void tick(), LOG_POLL_MS);
    };
    void tick();
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [read, terminal]);

  useEffect(() => {
    const el = box.current;
    if (follow && el !== null) el.scrollTop = el.scrollHeight;
  }, [lines, follow]);

  const firstSeq = lines[0]?.seq ?? 1;
  const hasEarlier = firstSeq > 1;
  async function loadEarlier() {
    setLoadingEarlier(true);
    try {
      const afterSeq = Math.max(0, firstSeq - 1 - LOG_PAGE);
      const result = await client.getOperationLogs(orgId, operationId, {
        afterSeq,
        limit: LOG_PAGE,
        ...(attempt === null ? {} : { attempt }),
      });
      const merged = prependLines(lines, result.items);
      setLines(merged.lines);
      if (merged.cutTail) {
        cut.current = true;
        setCutTail(true);
        onFollow(false);
      }
      setFailed(false);
    } catch {
      setFailed(true);
    } finally {
      setLoadingEarlier(false);
    }
  }

  const shown = lines.filter((line) => levelRank(line.level) >= levelRank(minLevel));
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-3">
        {hasEarlier ? (
          <Button variant="secondary" size="sm" disabled={loadingEarlier} onClick={() => void loadEarlier()}>
            {loadingEarlier ? 'Loading…' : 'Load earlier'}
          </Button>
        ) : null}
        {cutTail ? (
          <Button variant="secondary" size="sm" onClick={onJumpToLatest}>
            Jump to the latest lines
          </Button>
        ) : null}
        <span className="text-sm text-text-muted">
          {String(shown.length)} {shown.length === 1 ? 'line' : 'lines'} shown
          {lines.length >= MAX_RENDERED_LINES ? ` (at most ${String(MAX_RENDERED_LINES)} are kept)` : ''}
        </span>
      </div>
      {failed ? (
        <p role="alert" className="text-danger">
          The logs could not be loaded. Trying again.
        </p>
      ) : null}
      {/* Log lines are never announced: aria-live is off. */}
      <div
        ref={box}
        role="log"
        aria-live="off"
        aria-label="Operation logs"
        tabIndex={0}
        className="max-h-96 overflow-auto rounded-md border border-border bg-surface p-2 font-mono text-sm"
      >
        {shown.length === 0 ? (
          <p className="text-text-muted">
            {terminal ? 'This operation wrote no log lines.' : 'No log lines yet.'}
          </p>
        ) : (
          shown.map((line) => (
            <div
              key={line.seq}
              id={`log-line-${String(line.seq)}`}
              tabIndex={-1}
              data-level={line.level}
              className="whitespace-pre-wrap break-all"
            >
              <span className="text-text-muted">{line.ts.replace('T', ' ').slice(0, 19)}</span>{' '}
              <span
                className={
                  line.level === 'error'
                    ? 'font-semibold text-danger'
                    : line.level === 'warn'
                      ? 'text-warning'
                      : ''
                }
              >
                [{line.level}]
              </span>{' '}
              {line.phase === null ? null : <span className="text-text-muted">{line.phase}: </span>}
              {line.message}
            </div>
          ))
        )}
      </div>
    </div>
  );
}

/**
 * The logs of an operation as plain text (FRONTEND.md section 5): a level filter, a follow toggle, an attempt
 * selector and "Load earlier". Lines are read in pages of 500 and polled every 2 s while the operation is
 * not terminal. At most 5,000 lines are kept and rendered. The region has `aria-live="off"`: lines are not
 * announced. Scrolling to the end is immediate, so there is no smooth scrolling to reduce.
 */
export function LogViewer({ operation }: { operation: OperationDto }) {
  const [attempt, setAttempt] = useState<number | null>(null);
  const [level, setLevel] = useState<Level>('debug');
  const [follow, setFollow] = useState(true);
  const [nonce, setNonce] = useState(0);
  const attempts = Array.from({ length: Math.max(operation.attemptCount, 1) }, (_, i) => i + 1);
  return (
    <section aria-labelledby="logs-heading" className="flex flex-col gap-3">
      <h2 id="logs-heading" className="text-lg font-semibold">
        Logs
      </h2>
      <div className="flex flex-wrap items-end gap-4">
        <div className="flex flex-col gap-1">
          <label htmlFor="log-attempt" className="font-medium">
            Attempt
          </label>
          <Select
            id="log-attempt"
            className="w-auto"
            value={attempt === null ? '' : String(attempt)}
            onChange={(event) => {
              setAttempt(event.target.value === '' ? null : Number(event.target.value));
              setFollow(true);
            }}
          >
            <option value="">All attempts</option>
            {attempts.map((n) => (
              <option key={n} value={String(n)}>
                Attempt {String(n)}
              </option>
            ))}
          </Select>
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="log-level" className="font-medium">
            Level
          </label>
          <Select
            id="log-level"
            className="w-auto"
            value={level}
            onChange={(event) => {
              setLevel(event.target.value as Level);
            }}
          >
            {LEVELS.map((l) => (
              <option key={l} value={l}>
                {LEVEL_LABEL[l]}
              </option>
            ))}
          </Select>
        </div>
        <Checkbox label="Follow new lines" checked={follow} onCheckedChange={setFollow} />
      </div>
      <LogStream
        key={`${String(attempt)}:${String(nonce)}`}
        operation={operation}
        attempt={attempt}
        minLevel={level}
        follow={follow}
        onFollow={setFollow}
        onJumpToLatest={() => {
          setNonce((n) => n + 1);
          setFollow(true);
        }}
      />
    </section>
  );
}
