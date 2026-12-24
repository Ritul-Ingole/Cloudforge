# @cloudforge/sdk

TypeScript client for the CloudForge public API v1. The types come from the committed OpenAPI file
(`apps/api/openapi/openapi.json`) through `openapi-typescript`. The package imports no other `@cloudforge/*` package.

```ts
import { createCloudForgeClient, CloudForgeApiError } from '@cloudforge/sdk';

const cf = createCloudForgeClient({ baseUrl: 'http://localhost:4000', apiKey: process.env.MY_KEY! });
const env = await cf.environments.create(orgId, { projectId, name, specId, ref: { type: 'branch', name: 'main' } });
```

`baseUrl` is the server origin, without `/v1`. Every method takes the organization ID first.

## Idempotency and retries

- Each `POST` and `DELETE` the SDK exposes is idempotent. The SDK creates one `Idempotency-Key` (`crypto.randomUUID()`) per call, or uses `opts.idempotencyKey`, and sends the same key again on every retry.
- Only `429`, `503` and network errors are retried, up to 3 times. The delay is the `Retry-After` seconds when present (an HTTP date falls back to backoff), otherwise `500 ms * 2^n` with full jitter. Both are capped at 10 s.
- `422` and every other `4xx` are never retried. Retrying is safe only because every `POST` and `DELETE` the SDK exposes is idempotent.

## Errors

Every failure throws `CloudForgeApiError` with `status`, `code`, `requestId` and optional `details`.

| Case | status | code |
|---|---|---|
| API error envelope | HTTP status | the envelope code |
| Body that is not an envelope (for example proxy HTML) | HTTP status | `HTTP_<status>` (`requestId` from `X-Request-Id`, else empty) |
| No answer after the last retry | 0 | `NETWORK_ERROR` |
| `waitForTerminal` timeout | 0 | `CLIENT_TIMEOUT` |

Error messages never contain the API key.

## Waiting for an operation

`operations.waitForTerminal(orgId, opId, { pollMs = 2000, timeoutMs = 600000 })` stops at `succeeded`, `failed`, `cancelled` or `outcome_unknown`. `retry_wait` and `cancel_requested` are not terminal.

## Webhooks

```ts
verifyWebhookSignature({ secret, header, rawBody }); // true or false, never throws
```

Pass the raw request bytes. A timestamp more than 300 s away from now is refused (`toleranceSeconds` changes the limit).

## Build and types

- `pnpm sdk:generate` regenerates `src/generated/schema.ts` from the OpenAPI file.
- `pnpm --filter @cloudforge/sdk build` writes ESM and `.d.ts` to `dist/`. Inside this workspace the `development` export condition points to `src`.
- The package is private and is not published.
