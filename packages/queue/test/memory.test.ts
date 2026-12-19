import { createFakeClock } from '@cloudforge/core';
import { describe, expect, it } from 'vitest';
import { createMemoryQueue } from '../src/index.js';

function setup(visibilityTimeoutSeconds = 30) {
  const clock = createFakeClock('2026-01-01T00:00:00Z');
  const queue = createMemoryQueue({ clock, visibilityTimeoutSeconds });
  return { clock, queue };
}

describe('memory queue', () => {
  it('returns messages in FIFO order with deterministic ids and receive count 1', async () => {
    const { queue } = setup();
    await queue.send([
      { id: 'a', body: 'one' },
      { id: 'b', body: 'two' },
    ]);
    const got = await queue.receive(10, 0);
    expect(got.map((m) => [m.messageId, m.body, m.receiveCount])).toEqual([
      ['mem-msg-1', 'one', 1],
      ['mem-msg-2', 'two', 1],
    ]);
  });

  it('hides a received message until the visibility timeout ends', async () => {
    const { clock, queue } = setup(30);
    await queue.send([{ id: 'a', body: 'x' }]);
    await queue.receive(1, 0);
    expect(queue.inspect()).toMatchObject({ visible: 0, inFlight: 1 });
    clock.advance(29_000);
    expect(await queue.receive(1, 0)).toEqual([]);
    clock.advance(1000);
    expect(queue.inspect()).toMatchObject({ visible: 1, inFlight: 0 });
  });

  it('redelivers with an incremented receive count and a new receipt handle', async () => {
    const { clock, queue } = setup(30);
    await queue.send([{ id: 'a', body: 'x' }]);
    const [first] = await queue.receive(1, 0);
    clock.advance(30_000);
    const [second] = await queue.receive(1, 0);
    expect(second?.receiveCount).toBe(2);
    expect(second?.receiptHandle).not.toBe(first?.receiptHandle);
    expect(second?.messageId).toBe(first?.messageId);
  });

  it('moves a message to the dlq after 5 receives', async () => {
    const { clock, queue } = setup(30);
    await queue.send([{ id: 'a', body: 'poison' }]);
    for (let i = 1; i <= 5; i += 1) {
      const [m] = await queue.receive(1, 0);
      expect(m?.receiveCount).toBe(i);
      clock.advance(30_000);
    }
    expect(await queue.receive(1, 0)).toEqual([]);
    expect(await queue.dlqDepth()).toBe(1);
    expect(queue.inspect()).toEqual({
      visible: 0,
      inFlight: 0,
      dlq: [{ body: 'poison', receiveCount: 5 }],
      delayed: 0,
    });
  });

  it('keeps a delayed message hidden until the delay passes', async () => {
    const { clock, queue } = setup();
    await queue.send([{ id: 'a', body: 'later', delaySeconds: 10 }]);
    expect(queue.inspect()).toMatchObject({ visible: 0, delayed: 1 });
    expect(await queue.receive(1, 0)).toEqual([]);
    clock.advance(10_000);
    expect(queue.inspect()).toMatchObject({ visible: 1, delayed: 0 });
    expect((await queue.receive(1, 0)).map((m) => m.body)).toEqual(['later']);
  });

  it('extendVisibility(handle, 0) makes the message visible at once', async () => {
    const { queue } = setup();
    await queue.send([{ id: 'a', body: 'x' }]);
    const [m] = await queue.receive(1, 0);
    await queue.extendVisibility(m?.receiptHandle ?? '', 0);
    expect((await queue.receive(1, 0))[0]?.receiveCount).toBe(2);
  });

  it('extendVisibility pushes the redelivery time out', async () => {
    const { clock, queue } = setup(30);
    await queue.send([{ id: 'a', body: 'x' }]);
    const [m] = await queue.receive(1, 0);
    await queue.extendVisibility(m?.receiptHandle ?? '', 120);
    clock.advance(119_000);
    expect(await queue.receive(1, 0)).toEqual([]);
    clock.advance(1000);
    expect(await queue.receive(1, 0)).toHaveLength(1);
  });

  it('delete removes the message for good', async () => {
    const { clock, queue } = setup(30);
    await queue.send([{ id: 'a', body: 'x' }]);
    const [m] = await queue.receive(1, 0);
    await queue.delete(m?.receiptHandle ?? '');
    clock.advance(60_000);
    expect(await queue.receive(1, 0)).toEqual([]);
    expect(queue.inspect()).toEqual({ visible: 0, inFlight: 0, dlq: [], delayed: 0 });
  });

  it('ignores stale and unknown receipt handles in delete and extendVisibility', async () => {
    const { clock, queue } = setup(30);
    await queue.send([{ id: 'a', body: 'x' }]);
    const [first] = await queue.receive(1, 0);
    clock.advance(30_000);
    const [second] = await queue.receive(1, 0);
    await queue.delete(first?.receiptHandle ?? '');
    await queue.extendVisibility(first?.receiptHandle ?? '', 0);
    await queue.delete('unknown');
    await queue.extendVisibility('unknown', 0);
    expect(queue.inspect()).toMatchObject({ inFlight: 1, visible: 0 });
    await queue.delete(second?.receiptHandle ?? '');
    expect(queue.inspect()).toMatchObject({ inFlight: 0, visible: 0 });
  });

  it('receive honours max and never blocks on waitSeconds', async () => {
    const { queue } = setup();
    await queue.send([
      { id: 'a', body: '1' },
      { id: 'b', body: '2' },
      { id: 'c', body: '3' },
    ]);
    expect(await queue.receive(2, 20)).toHaveLength(2);
    expect(await queue.receive(10, 20)).toHaveLength(1);
    expect(await queue.receive(10, 20)).toEqual([]);
  });

  it('send returns no failed ids and ping resolves', async () => {
    const { queue } = setup();
    expect(await queue.send([{ id: 'a', body: 'x' }])).toEqual({ failedIds: [] });
    await expect(queue.ping()).resolves.toBeUndefined();
  });
});
