# M9 local-docker demo: evidence (CF-067)

Every timing below is a **single local measurement** on one machine. None of them is a benchmark.

## Record

| Item                     | Value                                                                                                                            |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| UI run (both environments) | 2026-12-21 (UTC), before the CF-065 destroy fix                                                                                |
| Scripted runs and suites | 2026-12-24 (UTC), on the final code                                                                                              |
| Commit                   | `fe82141` (CF-065, including the destroy fix and `scripts/demo-local.mjs`)                                                       |
| Machine                  | Apple M3, arm64, 16 GB RAM, macOS 27.2.1                                                                                         |
| Node, pnpm               | v24.21.0, 10.34.9                                                                                                                |
| Docker                   | 29.10.2 (Docker Desktop; its VM has 8 CPUs and about 8.3 GB of memory)                                                           |
| Terraform                | v1.16.7 (the pinned binary inside the repository, selected with `TERRAFORM_BIN`)                                                 |
| Project                  | project `notes` (repository fixture `demo-notes`), organization `acme`, target `local` (kind `local_docker`)                     |
| People                   | Carol (developer) created and approved in the UI. The live org policy has `requireSeparateApprover` false, so no second approver |

Out of scope for this run, as agreed: the AI Architect, the fault demo and Grafana.

## What the evidence covers

- The **UI run** happened before the CF-065 destroy fix. It shows the product experience: copy, waits and the notes app.
- The **scripted run** and the **docker suite** ran on the final commit and cover the create, ready and delete path on the final code.

## UI run

Both environments were created in the browser from project `notes` on target `local`. Carol approved her own plan.

**Time to ready** is the span from the apply operation's creation to the `environment.ready` event, both server timestamps. **Prepare** and **apply** are the operation's `createdAt` to `finishedAt`.

| Environment        | Spec                                  | Prepare | Apply  | Time to ready | Delete (request to `environment.deleted`) |
| ------------------ | ------------------------------------- | ------- | ------ | ------------- | ----------------------------------------- |
| `new-environment`  | revision 1, no seed line              | 3.31 s  | 10.66 s | 10.64 s       | 26.84 s                                   |
| `new-environment2` | revision 2, seed line added by hand   | 1.94 s  | 9.43 s | 9.42 s        | 26.95 s                                   |

`new-environment2` has the id `01a297f2-a799-756b-86a1-dfec795878bc`. Carol clicked approve at 3:04:10 pm local time (09:34:10 UTC, which matches the apply operation's creation) and saw the Ready badge after about 10 to 11 s in the browser. She clicked delete at 3:21:10 pm and saw `deleted` about 27 s later.

### Notes app

- `new-environment` (no seed line): the environment reached Ready, but the notes app could not store or list anything. `/api/notes` returned `{"error":"unavailable"}`, and the API log showed `relation "notes" does not exist`. The note `note1` was not saved. The environment was deleted.
- `new-environment2` (seed line added): the page listed the two seeded notes. A note `note2` was added and listed, and the database row was confirmed (id 3). Web, API and database are wired correctly.

### Deletion check for `new-environment2`

Before the delete (environment running):

```text
$ docker ps -a --filter label=cloudforge.env=01a297f2-a799-756b-86a1-dfec795878bc
cf-new-environment2-0ce1db-web   Up 6 minutes (healthy)
cf-new-environment2-0ce1db-api   Up 6 minutes (healthy)
cf-new-environment2-0ce1db-db    Up 6 minutes (healthy)

$ docker network ls --filter label=cloudforge.env=01a297f2-a799-756b-86a1-dfec795878bc
cf-new-environment2-0ce1db
```

After the delete:

```text
$ docker ps -a --filter label=cloudforge.env=01a297f2-a799-756b-86a1-dfec795878bc
CONTAINER ID   IMAGE     COMMAND   CREATED   STATUS    PORTS     NAMES

$ docker network ls --filter label=cloudforge.env=01a297f2-a799-756b-86a1-dfec795878bc
NETWORK ID   NAME      DRIVER    SCOPE
```

Both filters print nothing. All containers and networks carrying `cloudforge.managed=true` also counted 0 and 0.

For `new-environment` no label check was captured. A container listing taken after its delete showed only the containers of the second environment.

## Scripted runs (`pnpm demo:local`)

Run from the committed script. Here **time to ready** is the apply operation's `createdAt` to `finishedAt`, not the event time. For `new-environment2` the two methods differ by 0.01 s (9.43 s against 9.42 s).

| Target         | Label        | Time to ready | Delete  | Outcome             | Managed containers and networks afterwards |
| -------------- | ------------ | ------------- | ------- | ------------------- | ------------------------------------------ |
| `simulated`    | single run   | 0.86 s        | 0.72 s  | `ready_and_deleted` | not applicable                             |
| `local-docker` | warm cache   | 9.5 s         | 26.57 s | `ready_and_deleted` | 0 and 0                                    |

The `local-docker` run followed the UI run, so images and the provider plugin were already cached. A first run on an empty cache was not measured. The script builds its spec from the analysis without editing it, so the notes app behind this run has no `notes` table (see finding 1). The platform's health checks do not look at database tables, so the run still reaches Ready.

An earlier pair of scripted runs on 2026-12-21, before the CF-065 fix, gave 1.16 s and 1.09 s for `simulated` and 9.3 s and 25.9 s for `local-docker`.

## Automated suites

One strictly sequential run, in this order, on commit `fe82141`. The docker suite has a 15 minute budget.

| Suite       | Command                | Result                              | Duration                    |
| ----------- | ---------------------- | ----------------------------------- | --------------------------- |
| Unit and web | `pnpm test:unit`      | 2905 passed in 175 files            | 21 s (vitest 20.1 s)        |
| Integration | `pnpm test:integration` | 1120 passed in 67 files            | 31 s (vitest 29.8 s)        |
| e2e         | `pnpm test:e2e`        | 22 passed, 2 skipped                | 80 s                        |
| Docker      | `pnpm test:docker`     | 11 passed in 9 files                | 119 s (vitest 118.7 s)      |

`pnpm test:unit` runs the unit and web projects together. Separately, web is 588 tests in 45 files, so unit alone is 2317 tests in 130 files.

Managed containers and networks counted 0 and 0 before and after the four suites, and ports 3000, 4000, 9229, 9230, 3100 and 4100 were free afterwards.

The two skipped e2e tests are placeholders for features that are not built yet:

- E2E-08, "the diagnosis panel works with the mock AI", is enabled in CF-072.
- E2E-09, "the AI Architect proposes a valid spec that opens in the editor", is enabled in CF-071.

## Findings

1. **The draft spec has no seed line, by design.** Analysis carries no seed information, so a draft never contains `seed.sqlFile` (REPO_INTELLIGENCE, section 9). The UI run needed one manual edit of the spec's `db` component (`seed: sqlFile: db/seed.sql`). Without it the notes app has no table, which is what happened in `new-environment`. A scripted `local-docker` run behaves the same way.
2. **A hydration warning in the browser console, dev only.** Next.js reported that a `cz-shortcut-listen` attribute on `<body>` did not match the server HTML. A browser extension adds that attribute before React loads. It does not come from the application, and it did not affect sign-in.
3. **`pnpm infra:status` reports Terraform as not installed.** It looks on `PATH`, not at `TERRAFORM_BIN`. The worker's own check uses `TERRAFORM_BIN` and passes, so the demo was not affected.
4. **The M9 run found a defect in the destroy path, fixed in CF-065 (`fe82141`).**
   - **What happened:** After a crash during apply, `crash-recovery.docker.test.ts` failed 3 times out of 3 attempts. The destroy ended with `TF_DESTROY_FAILED` ("timeout while waiting for state to become 'removed'").
   - **Cause:** Terraform's state held only the network. The database container was running but had never been recorded. Terraform removes only what its state lists, so the running container kept its network in use.
   - **Fix:** `adapter.destroy` now removes containers carrying this environment's three ownership labels (`managed`, org, environment) that the state does not record, before the Terraform destroy, and the same kind of network afterwards. It re-inspects the labels before each removal and removes by full id.
   - **Tests:** 11 new unit tests, and a docker test (`untracked-container.docker.test.ts`) that starts a labelled container outside Terraform, deletes the environment and checks it is gone while look-alikes of another environment and another organization stay running.
5. **The crash-recovery test did not take the untracked path after the fix.** It passed 5 times in a row (10.6 s to 11.7 s each), and an operation-log poll found no sweep line in any of the 5. Before the fix, 3 of the 4 runs were on that path (the first 3 failed and a fourth passed). **The timing difference between those runs is unexplained.** The test kills Terraform as soon as the first container exists, so whether Terraform has recorded it first is a race. The fix is covered by the unit tests and the docker test, not by the crash test.
6. **Environment notes for a fresh machine.** At the start of the final session Docker Desktop was not running, and a PostgreSQL 15 service installed on the host held port 5432, which stopped the CloudForge Postgres container from starting. Both were resolved by the owner. Neither is a product defect, and both belong in the local setup guide.

## Acceptance criteria

- **AC-1**, UI-driven local Docker demo reaches Ready and the app works: met by `new-environment2` (notes listed and `note2` added). `new-environment` reached Ready without a working app, which finding 1 explains.
- **AC-2**, deletion leaves no labelled containers or networks: met for `new-environment2`, and for the scripted run and the docker suite on the final code.
- **AC-3**, time to ready recorded as a single local measurement with machine details: met (9.42 s and 10.64 s, with the machine table above).
- **AC-4**, all four suites pass in the same session: met, with the counts above.
- **AC-5**, `pnpm demo:local` completes on both targets and prints the documented JSON lines: met.
