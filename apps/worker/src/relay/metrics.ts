/** In-memory gauges until the metrics package arrives (CF-077). */
export type RelayMetrics = {
  /** Age in seconds of the oldest unpublished operation row (`cf_outbox_lag_seconds`). */
  outboxLagSeconds: number;
  published: number;
  failed: number;
};

export const relayMetrics: RelayMetrics = { outboxLagSeconds: 0, published: 0, failed: 0 };

export function resetRelayMetrics(): void {
  relayMetrics.outboxLagSeconds = 0;
  relayMetrics.published = 0;
  relayMetrics.failed = 0;
}
