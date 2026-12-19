import type { Clock } from '@cloudforge/core';

export type ReceivedMessage = {
  messageId: string;
  receiptHandle: string;
  body: string;
  receiveCount: number;
};

export interface QueuePort {
  /** Sends up to 10 messages. IDs come from the caller; failed ones are returned in input order. */
  send(messages: { id: string; body: string; delaySeconds?: number }[]): Promise<{ failedIds: string[] }>;
  receive(max: number, waitSeconds: number): Promise<ReceivedMessage[]>;
  extendVisibility(receiptHandle: string, seconds: number): Promise<void>;
  delete(receiptHandle: string): Promise<void>;
  dlqDepth(): Promise<number>;
  ping(): Promise<void>;
}

export type MemoryQueueState = {
  visible: number;
  inFlight: number;
  dlq: { body: string; receiveCount: number }[];
  delayed: number;
};

export type SqsQueueConfig = { endpoint?: string; region: string; queueUrl: string; dlqUrl: string };

export type MemoryQueueOptions = { visibilityTimeoutSeconds?: number; clock?: Clock };

export class QueueError extends Error {
  readonly code: 'QUEUE_UNAVAILABLE' | 'QUEUE_BATCH_TOO_LARGE';

  constructor(code: QueueError['code'], message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'QueueError';
    this.code = code;
  }
}
