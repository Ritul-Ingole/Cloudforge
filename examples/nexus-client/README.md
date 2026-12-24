# nexus-client example

Shows how an outside program uses CloudForge through the SDK and an API key only.

## `run.mjs`

Creates an environment, plans it, approves the plan, waits for the apply, deletes the environment and waits for
`environment.deleted`. It prints one line per step and exits 1 on any unexpected state.

Needs an API key with the scopes `read`, `environments:write` and `plans:approve-local`, and a spec on a local target
(`simulated` or `local_docker`). Keys never approve `aws` plans.

| Variable | Meaning |
|---|---|
| `CF_BASE_URL` | API origin, for example `http://localhost:4000` |
| `CF_API_KEY` | the API key |
| `CF_ORG_ID`, `CF_PROJECT_ID`, `CF_SPEC_ID` | the IDs to use |

From the repository root:

```bash
CF_BASE_URL=... CF_API_KEY=... CF_ORG_ID=... CF_PROJECT_ID=... CF_SPEC_ID=... \
  pnpm exec tsx --conditions=development examples/nexus-client/run.mjs
```

## `webhook-receiver.mjs`

Listens on `127.0.0.1` (port `CF_RECEIVER_PORT`, default 4900), checks `CloudForge-Signature` over the raw body with
`verifyWebhookSignature`, answers 200 for a valid delivery and 401 otherwise, and logs only the event type.
`CF_WEBHOOK_SECRET` (the `whsec_` secret shown once when the subscription is created) is required. Subscriptions to
`127.0.0.1` need `WEBHOOK_ALLOW_LOCALHOST=true` on the worker.

The integration test `apps/worker/test/sdk-example.int.test.ts` runs both scripts against a test API.
