import { context, trace, TraceFlags } from '@opentelemetry/api';
import { describe, expect, it } from 'vitest';
import {
  createTelemetry,
  currentTraceIds,
  currentTraceparent,
  traceLogMixin,
  withSpan,
} from '../src/index.js';
import { startMemoryTelemetry } from './helpers.js';

const TRACEPARENT = /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/;

describe('T-OBS spans with telemetry off', () => {
  it('runs the function, returns its value and reports no trace', async () => {
    const out = await withSpan('x', { a: 1 }, (span) => {
      span.setAttribute('b', 'c');
      return Promise.resolve(42);
    });
    expect(out).toBe(42);
    expect(currentTraceparent()).toBeNull();
    expect(currentTraceIds()).toBeNull();
    expect(traceLogMixin()).toEqual({});
    expect(createTelemetry().traceparent()).toBeNull();
  });

  it('rethrows an error from the function', async () => {
    await expect(withSpan('x', {}, () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
  });
});

describe('T-OBS spans with the SDK', () => {
  it('records name, attributes, nesting and ends the span', async () => {
    const run = await startMemoryTelemetry();
    await withSpan('outer', { 'cf.phase': 'x', n: 2 }, async () => {
      await withSpan('inner', {}, () => Promise.resolve(1));
    });
    const { spans } = await run.stop();
    const outer = spans.find((s) => s.name === 'outer');
    const inner = spans.find((s) => s.name === 'inner');
    expect(outer?.attributes['cf.phase']).toBe('x');
    expect(outer?.attributes['n']).toBe(2);
    expect(inner?.parentSpanContext?.spanId).toBe(outer?.spanContext().spanId);
    expect(inner?.spanContext().traceId).toBe(outer?.spanContext().traceId);
  });

  it('records an error as status and error type, never the message', async () => {
    const run = await startMemoryTelemetry();
    const err = Object.assign(new Error('password=hunter2'), { code: 'TF_APPLY_FAILED' });
    await expect(withSpan('boom', {}, () => Promise.reject(err))).rejects.toBe(err);
    const { spans } = await run.stop();
    const span = spans[0];
    expect(span?.status.code).toBe(2);
    expect(span?.attributes['error.type']).toBe('TF_APPLY_FAILED');
    expect(JSON.stringify(span?.attributes)).not.toContain('hunter2');
    expect(span?.status.message ?? '').not.toContain('hunter2');
    expect(span?.events).toEqual([]);
  });

  it('gives a traceparent in W3C format and trace IDs for logs inside a span', async () => {
    const run = await startMemoryTelemetry();
    let seen:
      | { tp: string | null; ids: ReturnType<typeof currentTraceIds>; mixin: Record<string, unknown> }
      | undefined;
    await withSpan('s', {}, () => {
      seen = { tp: createTelemetry().traceparent(), ids: currentTraceIds(), mixin: traceLogMixin() };
      return Promise.resolve();
    });
    await run.stop();
    expect(seen?.tp).toMatch(TRACEPARENT);
    expect(seen?.ids?.traceId).toHaveLength(32);
    expect(seen?.mixin).toEqual(seen?.ids);
    expect(seen?.tp).toBe(`00-${seen?.ids?.traceId ?? ''}-${seen?.ids?.spanId ?? ''}-01`);
  });

  it('adds a link to the span of a traceparent', async () => {
    const run = await startMemoryTelemetry();
    const tp = `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`;
    await withSpan('operation.execute', {}, () => Promise.resolve(), { linkTo: tp });
    await withSpan('no-link', {}, () => Promise.resolve(), { linkTo: 'garbage' });
    const { spans } = await run.stop();
    const linked = spans.find((s) => s.name === 'operation.execute');
    expect(linked?.links).toHaveLength(1);
    expect(linked?.links[0]?.context.traceId).toBe('a'.repeat(32));
    expect(linked?.links[0]?.context.spanId).toBe('b'.repeat(16));
    expect(spans.find((s) => s.name === 'no-link')?.links).toEqual([]);
  });

  it('is parent-based: a child of an unsampled parent is not recorded', async () => {
    const run = await startMemoryTelemetry();
    const unsampled = trace.setSpanContext(context.active(), {
      traceId: 'c'.repeat(32),
      spanId: 'd'.repeat(16),
      traceFlags: TraceFlags.NONE,
      isRemote: true,
    });
    await context.with(unsampled, () => withSpan('child', {}, () => Promise.resolve()));
    await withSpan('root', {}, () => Promise.resolve());
    const { spans } = await run.stop();
    expect(spans.map((s) => s.name)).toEqual(['root']);
  });
});
