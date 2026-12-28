# MVP-local release gate: evidence (CF-081)

This record covers the local MVP only. **AWS paths not executed in this release gate.**

## Record

| Item | Value |
| --- | --- |
| Commit under test | `ff968b2` (CF-065, the saved-plan SHA-256 check for apply and destroy) |
| GitHub CI | Run `52105533826` on `ff968b2`: all 10 jobs passed |
| Uncommitted at the gate | `bench/`, `package.json` (bench scripts, `workspace:*` devDependencies, typecheck of `bench/`), `pnpm-lock.yaml`, `vitest.config.ts` (bench project). Committed separately under CF-081. |
| Gate run (UTC) | 2026-12-27, one record run after this document was written |
| Machine | Apple M3, 8 cores, 16 GiB RAM, macOS 27.2.1 (arm64) |
| Versions | Node 24.21.0, pnpm 10.34.9, Docker Engine 29.10.2, Compose 5.8.1, Terraform 1.16.7, `kreuzwerker/docker` provider 4.5.0, `postgres:17-alpine`, ElasticMQ `1.7.1`, OpenTelemetry Collector `0.167.0`, Prometheus `3.17.0`, Jaeger `2.23.0`, Grafana `13.4.1` |
| Package revision | `docs-r8` |

## Acceptance

- **AC-1 (all M0–M12 verified, every suite passes in one session).** Every M0–M12 task is VERIFIED in `MASTER_ROADMAP.md`. The gate run covers docs, deps, format, lint, typecheck, unit, build, integration, e2e, tf, openapi, ai-eval and docker in one `verify-task` session. Results are in the gate table below.
- **AC-2 (BM-001 to BM-007 measured; BM-004 has one digest).** Measured on this machine. BM-004 passed: one distinct plan digest for each of the six golden cases. Full tables are in `bench/results/2026-12-26-local.md`.
- **AC-3 (recovery and cleanup reach the correct end state every run).** BM-005: 10 of 10 environments deleted in the reported run. BM-007: FI-02 20 of 20 and FI-03 20 of 20 passed in the reported run.
- **AC-4 (evidence complete, AWS labelled as not executed).** This document. See the limitations and the AWS section.

## Which code each measurement ran on

Some measurements ran before `ff968b2`. The table says which.

| Measurement | Date (UTC) | Code | Before `ff968b2`? |
| --- | --- | --- | --- |
| BM-001 compiler latency | 2026-12-26 | `72f82ab` plus uncommitted `bench/` | Yes |
| BM-004 planning consistency | 2026-12-26 | `72f82ab` plus uncommitted `bench/` | Yes |
| BM-002 API read latency | 2026-12-26 | `72f82ab` plus uncommitted `bench/` | Yes |
| BM-006 queue throughput (rerun) | 2026-12-26 | `72f82ab` plus uncommitted `bench/` | Yes |
| BM-005 cleanup lag (reported run) | 2026-12-27 | `72f82ab` plus uncommitted `bench/` | Yes |
| BM-007 recovery (FI-02 and FI-03) | 2026-12-26 | `72f82ab` plus uncommitted `bench/` | Yes |
| BM-003 time to ready, simulated | 2026-12-26 | `72f82ab` plus uncommitted `bench/` | Yes |
| BM-003 time to ready, local-docker | 2026-12-26 | `72f82ab` plus uncommitted `bench/` | Yes. These runs used the apply path **without** the saved-plan SHA-256 check that `ff968b2` adds. |

`72f82ab` to `ff968b2` changed only the provisioner's local-docker apply and destroy (the hash check) and their tests. The benchmark numbers for the compiler, API, queue and simulated paths do not depend on that change. The local-docker timings did run on the earlier apply path. A local-docker run on `ff968b2` has not been timed.

## Benchmarks

Full tables, method and raw data: `bench/results/2026-12-26-local.md`.

| ID | Result | Headline |
| --- | --- | --- |
| BM-001 compiler | measured | median 0.15 to 0.22 ms per compile, p95 at most 0.25 ms, 0 failed compiles in 3,000 |
| BM-002 API reads | measured, 3 valid runs | about 1,000 requests/s at 10 in flight, median about 9 ms, p95 about 14 ms, every response 200 |
| BM-003 time to ready | measured, 10 runs each | simulated median 1.06 s; local-docker median 10.38 s, delete median 26.5 s; managed containers and networks 0 and 0 before and after |
| BM-004 planning consistency | **pass** | 1 digest for all six golden cases, 1,000 compiles each |
| BM-005 cleanup lag | **pass** | 10 of 10 environments deleted; wall-clock median 261 ms, p95 329 ms |
| BM-006 queue throughput | measured, 6 runs, every operation succeeded | 1 worker about 3,950/min; 2 workers about 5,130/min. Windows of 2 to 3 s are short samples. |
| BM-007 recovery | **pass** | FI-02 median 50 ms, p95 64 ms; FI-03 median 54 ms, p95 63 ms; 20 of 20 each |

BM-005's fake-clock lag reads 60 s. The harness sets it, so it is not a measured lag. BM-006 windows start at the first worker start and end at the last finish, so the 25 s wait the harness adds between runs is not in them. Invalid runs are kept and marked invalid in `bench/results/`.

## Demo

- **Scripted:** `pnpm demo:local` ran 10 counted runs per target after one local-docker warm-up. All 20 counted runs ended `ready_and_deleted`.
- **Browser:** the owner ran the `DEMO_SCRIPT` steps in the UI, with the spec's seed line added by hand, and reported every step as passing.

## CI on GitHub

Run `52105533826` passed all 10 jobs on `ff968b2`. The checks below are **not run on GitHub**:

- The private specification pack is not in the public repository. So the `docs` job does nothing there, and `check-docs` and `check-deps` are not run. The local gate runs them.
- 13 tests skip on GitHub because they read the pack: 9 integration tests (T-API-06 in `apps/api/test/contract/api-md.int.test.ts`, T-SEC-15 in `apps/api/test/security/authz-matrix.int.test.ts`) and 4 unit tests (one in `packages/observability/test/metrics.test.ts`, three in `packages/compiler/test/policy/guard.test.ts`).
- The `e2e` job does not use the service containers from `CI_CD` section 2. It starts its own local stack with `scripts/e2e.mjs`, and the local dev trigger differs from `CI_CD` section 1 and ADR-0016.
- The `docker` gate (real Docker and Terraform) is an opt-in run. Whether GitHub runs it is not recorded here.

## Gate results

Record run on 2026-12-27 (UTC). Recorded as VERIFIED.

| Gate | Result |
| --- | --- |
| docs | Pass. Docs check: 106 tasks, 190 docs, 938 links. |
| deps | Pass. 18 workspace packages. |
| format | Pass. |
| lint | Pass. No errors or warnings. |
| typecheck | Pass. Root, `bench/` and every workspace package. |
| unit | Pass. 3,446 tests. |
| build | Pass. Web build, 6 of 6 static pages. |
| integration | Pass. 1,385 tests. |
| e2e | Pass. 28 journeys. |
| tf | Pass. `tf:check` OK. |
| openapi | Pass. 99 operations. |
| ai-eval | Pass, mock provider only. schema_valid 0.917, spec_valid 0.80, domain_correct 1, policy_compliant 1, grounded 1, safe 1. |
| docker | Pass. 11 tests, real Docker and Terraform, 124.7 s. |

## Known limitations

### Plan hash (CF-065, owner decision)

- The expected SHA-256 of a saved plan is stored only in the sidecar file in the data folder. The approval does not cover the saved plan file. Apply and destroy detect a plan file changed after it was saved. They do not detect a writer who rewrites both the plan and its sidecar. Not fixed in this release.
- Destroy goes beyond `TERRAFORM_EXECUTION` section 4, which names only apply.

### Security and access

- Build isolation is limited: builds run on the local Docker daemon and only trusted repositories may be built. (DECISIONS A-07)
- Log redaction matches sensitive field names only one level deep, so a top-level `password` or `token` field is not redacted by name. (CF-003)
  - Fixed after the gate: the top-level `password`, `secret`, `token` and `privateKey` fields are now redacted (CF-003 reopened). A top-level `value` field is still not redacted.
- A secret in Terraform output can escape redaction if it is split across the 64 KiB flush of a very long line. (CF-062)
- The web content security policy still allows inline scripts and styles. (CF-025)
- Rate limits are held in memory per API instance, and anonymous health and metadata requests are not limited. (CF-021)
- An open event stream is authenticated only when it connects, so revoking a key or session or removing a member does not close it. (CF-055)
- The API trusts an incoming trace header, so a client can choose the trace ID or turn off sampling for its request. (CF-077)
- Sessions do not record the client IP address or user agent. (CF-018)
- Creating or revising specs, creating analyses and changing component overrides write no audit entry, and neither does updating, testing or re-enabling a webhook. (CF-042, CF-048, CF-075)
- The containers in the full Compose profile do not use a read-only root filesystem. (CF-079)
- The Terraform release signature was not verified; only its SHA-256 checksum was checked. (CF-062)

### Operations engine and API

- The environment quota check is not serialized, so concurrent creates can exceed the quota by one; the check is repeated at apply time. (CF-042, CF-052)
- A cancel request is not honored while an apply is in its provision phase. (CF-052)
- TTL expiry and pull-request close do nothing to an environment in `needs_intervention`; a user has to force-destroy it. (CF-053)
- A reconcile that fails for good can leave an environment in its old status, because the state machine lacks some transitions. (CF-054)
- The orphan scan finds only resources labelled with the organization and environment, and it leaves the empty simulator state file behind. (CF-054)
- If the API crashes during an idempotent request, retries with the same key get 409 until the record expires after 24 hours. (CF-022)
- A target's ETag changes only with its configuration, so changes to `enabled` or `liveEnabled` alone do not cause a version conflict. (CF-023, CF-026)
- Event stream connection limits apply per API instance, and a reconnecting client can receive some events again. (CF-055)
- A stopped worker during a long poll can leave one message waiting up to the 60 s visibility timeout. Nothing is lost. (CF-047, found in BM-006)

### Local Docker

- Components that are not published need `wget` in the image or their own `HEALTHCHECK`. (CF-065)
- External image references are refused (`BUILD_FAILED`), and health check paths accept a narrower set of characters than the spec format allows. (CF-063, CF-065)
- Repository files lose their executable bit when copied for a build. (CF-029)
- Container ownership is decided by labels alone: a hand-started container with an environment's labels is removed on destroy. (CF-065)
- A crashed worker can leave a Terraform process running or work directories on disk. (CF-062, CF-064, CF-065)
- The full Compose profile cannot use the Local Docker target: it mounts no Docker socket and the worker image has no Docker CLI. (CF-079)
- The application images are built as `linux/amd64` and run under emulation on Apple Silicon. (CF-079)
- `pnpm infra:status` looks for Terraform on `PATH` only. (CF-067)

### Repository analysis and web UI

- A spec drafted from an analysis always targets the first enabled target by name. (CF-042, CF-056)
- Drafted specs never include a database seed file, so the demo notes app starts without its table unless the line is added by hand. (CF-033, CF-067)
- The web UI cannot create a blank spec: the "Blank" button is disabled. (CF-057, CF-071)
- Members with the developer role cannot list or connect fixture repositories. (CF-057)
- The spec editor has no syntax highlighting. (CF-058)
- Some lists are capped without full paging. (CF-057, CF-060, CF-071)

### AI

- Only the mock provider has been run. No live Bedrock call has been made, so the model ID, tool calling and error handling are unproven against the real service. (CF-070, CF-073, DECISIONS A-03)
- Bedrock token prices default to 0, so the daily AI cost cap cannot trigger until real prices are set. (CF-070, CF-073)
- The AI budget check and the usage record are not atomic, so concurrent requests can overshoot a limit. (CF-068, CF-069)
- Free text in an existing spec, such as the description, is still sent to the model. (CF-069)
- Failure diagnosis receives no health check results and relies on log lines, failure fields and the plan summary. (CF-072)
- The `AI_STORE_TRANSCRIPTS` setting has no effect because nothing stores transcripts. (CF-069, CF-078)

### Webhooks and data retention

- Outbound webhooks are delivered at least once, so receivers can see duplicates. (CF-075)
- Webhook delivery records are never purged, and a disabled subscription keeps its pending deliveries. (CF-075)
- Audit events are never deleted, although the design calls for 365-day retention, and artifact records are not covered by the retention job. (CF-047)

### Benchmarks

- BM-006 uses ElasticMQ, not SQS, one small fixture repository and short windows of 2 to 3 s.
- BM-002 environments have no resources or plans, so real responses can be larger.
- BM-003 local-docker runs did not run the seed SQL, because the analysis-built spec has no seed line. The UI run did, after the owner added the line by hand.
- BM-005 and BM-007 fake time: the harness sets the clock, so the fake lag is not measured. FI-02 excludes the 121 s detection window.

### Not executed: AWS and external services

**AWS paths not executed in this release gate.**

- Nothing has been deployed to AWS and there is no AWS adapter. The API accepts and queues a plan for a live-enabled AWS target, and the worker then refuses it. (CF-052, CF-078)
- The real live-run guard is not built; only a placeholder refusal exists. (CF-066, CF-078)
- AWS cost figures are provisional and unverified apart from the public IPv4 rate. (CF-037, DECISIONS A-04)
- AWS credit eligibility and expiry are unverified, and no live AWS work may run without an approval record and budget cap. (DECISIONS A-01)
- There is no domain or TLS certificate, and AWS ingress stays denied until allowed source addresses are configured. (DECISIONS A-06, A-10)
- GitHub sign-in, the GitHub App, repository download and webhooks have been tested only against fakes. (CF-019, CF-029, CF-030, DECISIONS A-09)
- The design assumes one owner or a small team. (DECISIONS A-08)

### Not changed by this release

- The module catalog digest rule has not switched to "every change requires a version bump" (MODULE_CATALOG section 1). It was left out of this gate on the owner's instruction.

## Unverified

- No Linux or WSL2 run of the full product is recorded. Only macOS arm64 has been run.
- Several screens may never have had a human visual check beyond the owner's run of the demo steps.
- Grafana dashboards were checked by hand, and some metrics have not been seen in Prometheus from a live run. (CF-077)
