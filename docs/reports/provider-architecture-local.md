# Provider architecture and local qualification

Chat base `18d7e9df246cf519832f98c4505f8565431547eb`. macOS arm64, Node 24.22.1, Bun 1.3.14, Supabase CLI 3.8.0 and Docker Desktop engine 29.9.3. Supabase stayed on loopback. The subsequent private staging deployment used Clerk, SQLite and S3. There was no production change. After qualification, `or3-provider-supabase@0.1.0` was published to npm from its [public source](https://github.com/Saluana/or3-provider-supabase). The initial tests used an unpublished build. The package requires the matching Chat host integration. See the [local setup guide](../../public/_documentation/cloud/provider-supabase.md) and the [provider README](../../../or3-provider-supabase/README.md).

## Read-only audit and implementation choices

Five independent reviews covered database/sync, identity, object storage, deployment/tooling and cross-provider compatibility. The plan prioritized workspace authority, ordered history and unmodified deployment defaults, then reducing host work per provider. The tests below measure the result against the original behavior.

1. **Keep the workspace boundary.** [Session resolution](../../server/auth/session.ts) and [admin stores](../../server/admin/stores/registry.ts) use the selected sync store even without replication. Authentication verifies an external subject. OR3 provisions internal IDs, admits invitations and checks live roles. The wizard now shows the database choice independently of transfer. PostgreSQL registers the workspace and admin stores together, with its sync adapter gated separately.
2. **Preserve transaction semantics.** [Gateway admission](../../server/sync/gateway/data-handler.ts) and [history checks](../../server/utils/sync/history-incarnation.ts) are shared. A SQL dialect substitution would lose the transaction and migration guarantees of SQLite and Convex. The PostgreSQL implementation locks the workspace before allocating versions, checks membership in the transaction, persists replay fingerprints with the change, and snapshots stable version references. It retains history. The lazy pool has serialized, checksummed DDL and a Nitro shutdown hook.
3. **Keep file and session errors meaningful.** The [storage control plane](../../server/utils/storage/control-request.ts) owns session checks. The new adapter binds grants to subject, workspace, backend, operation and expiry, verifies private bucket status and checks original bytes and canonical metadata. Authentication distinguishes unavailable service from explicit session expiry. The host resolver disposer is scoped to its owner. The older Basic Auth sign-out safeguards remain.
4. **Centralize package selection.** [Role selection](../../shared/cloud/provider-compatibility.ts) feeds the application plan, wizard module list and install reasons. Distinct IDs resolve before deduplication. The existing limits ID `postgres` stays local. Unknown IDs keep conventional package resolution. The [wizard](../../shared/cloud/wizard/install-plan.ts) prefers a built local sibling and requests the pinned npm version when that directory is absent. Setup and startup share [endpoint validation](../../shared/cloud/local-provider-config.ts). The database URL is secret, including in save responses.
5. **Keep deployment qualification explicit.** [Versioned storage](../../packages/versioned-storage/runtime/server/versioned-runtime.ts) requires an enrolled SQLite/S3 pair. [Operator restore](../../packages/or3-cloud/src/backup/restore.ts) assumes SQLite. Neither was extended. The source-only option is absent from Docker choices. No changes to host dependencies, release pins, old migrations or default profiles.

## Authoring measurements

Counts use physical lines, including comments. The existing packages provide wider feature sets. Line counts describe the implementation size and do not establish feature parity.

- Three independent lists of role selections now use one selection function. Five repeated dependency loops became one. The full local choice produces three installation reasons, one package and one Nuxt entry. There are zero host imports of a Supabase SDK or PostgreSQL driver.
- The three registry implementations totaled 238 lines at the base commit. The same wrappers plus the new factory total 93 lines. Auth and workspace factories stay per lookup. Sync caching still invalidates on replacement. To change cache invalidation there is one implementation to review.
- A storage provider opting into both commit replay and chat references previously needed two client allowlist edits. Both flags now live in one package contract. Adding a complete provider still requires IDs, contract, wizard fields and validation. This change touched 23 existing non-test TypeScript/Vue host files and added three host implementation files including the typecheck tool.
- Six original manifests have 73 development dependency entries. Five tools recur in all six, or 25 repeated entries after the first set. Those repositories retain their standalone builds. The new package adds zero devDependencies and no generated host shims. It uses a 42-line [connected checker](../../scripts/providers/check.mjs) and requires the prepared sibling Chat toolchain. Its only direct runtime dependency is `postgres`.
- SQLite and Convex registration files measure 267 and 225 lines. The three new registration files total 56. The PostgreSQL sync, schema, membership guard, watcher, fingerprint and file intent modules total 842 lines. SQLite's main adapter is 3,911 lines and Convex has a 714-line gateway plus 3,798 lines of backend sync template. Workspace stores measure 1,166, 706 and 392 lines for SQLite, Convex and PostgreSQL. The new admin and database modules add 346 lines. The four storage modules total 379 lines. Local Supabase does not implement all the legacy adapters' operations.

## Before and after

The six sibling Vitest runs had identical pass, skip and failure counts. Each standalone TypeScript check passed. Each row lists the source revision tested with any pre-existing local edits preserved.

| Suite | Before | After | Qualification |
| --- | --- | --- | --- |
| Chat, same 43 files | 583 pass, 3 skip | 600 pass, 3 skip | Includes compatibility, configuration, session, gateway, storage and backup |
| Basic Auth `6774928` | 93 pass | 93 pass | Also used in the real PostgreSQL/filesystem journey |
| Clerk `d3ef874` | 54 pass | 54 pass | Local fixtures, no live Clerk sign-in |
| SQLite `33fc152` | 798 pass, 11 skip | 798 pass, 11 skip | Pinned fixtures and real mixed HTTP journey |
| Convex `31612f1` | 369 pass, 2 skip | 369 pass, 2 skip | Local suites with host aliases, no remote deployment |
| Filesystem `51ea9ca` | 172 pass, 41 fail | 172 pass, 41 fail | Identical sorted failing test names in three files. Pinned directory view unavailable on this Mac, with generation and usage failures. Ordinary transfers passed live. All 213 passed on Linux arm64 |
| S3 `b697a7e` | 290 pass, 10 skip | 290 pass, 10 skip | No external bucket qualification |
| Static and Basic Auth / SQLite / filesystem SSR | Both passed | Both passed | Optional package and driver physically absent from the after builds |

The static boundary suite covers local-only mode. The compatibility matrix checks installed modules for Clerk/Convex/Convex, Basic Auth/SQLite/filesystem, both auth providers with SQLite/S3, Clerk/SQLite/filesystem and Basic Auth/Convex with Convex or S3 storage. All eight subsets of the three local roles were checked for configuration and module selection. These are resolution checks. The first HTTP run covered the following stacks. See the browser checks below for the expanded matrix.

- Supabase Auth, PostgreSQL, Supabase Storage
- Supabase Auth, SQLite, Supabase Storage with the database URL omitted
- Basic Auth, PostgreSQL, filesystem with all Supabase API settings omitted

A disposable Bun consumer resolved the local file dependency, Nuxt export and driver. The packed server passed the production build check. The standard server contained no PostgreSQL driver. The mixed cases used runtime selections in that server with the standard modules present. Two consecutive runs of the disposable CLI harness passed. Each checked concurrent migration, refusal of a changed migration digest, reopen persistence, invite races, permissions, eight concurrent writes, duplicate IDs, frozen pagination, stale history, cursor bounds and quota contention. This database suite injects a test identity. The separate Nitro journeys used real sign-in, cookies, workspace provisioning, sync push/pull, upload, repeated commit, exact download bytes, original bytes in workspace export and sign-out. Both Supabase Auth stacks refreshed the session and denied a second confirmed account access to the first workspace and file. Both Supabase Storage runs rejected altered bytes. Each run removed its own project and checked Docker resources. The original run stopped at the HTTP boundary. The follow-up checks below cover the UI and offline recovery. All runs used synthetic identities and local services.

The original extended run passed 471 tests in 39 files. The expanded selection passed 887 tests in 67 files and the integration run passed 8 tests in two files. Suites overlap. Chat and connected provider type checks, changed-file lint, release version drift and whitespace checks passed. Nineteen provider unit tests passed. Two opt-in cases ran through their respective disposable CLI harnesses. The conditional PostgreSQL case ran separately on the real fixture. The new auth suite catches cookie/refresh ordering hidden by host provider mocks. The storage suite exercises transfer handlers, publication and authorization after reservation. The database suite tests actual commit ordering, visibility and rollback, which in-memory fixtures cannot reproduce.

The 41 filesystem failures had the same SHA-256 digest before and after, `7dd657f946b7852a801ebc77a1db3f8272f53e50749236dfd6ccdcfe377b7512`. To compare, sort the Vitest lines beginning with ` FAIL ` and include the final newline.

**Initial qualification gaps.** Generated shim checks passed for Clerk, filesystem and S3. SQLite and Convex failed before and after due to inbox-related symbol drift. Basic Auth is outside this generator's default list. SQLite's separate live-host fixture requires clean commit `8b74992cfa3d39e3126fdef3fb5d7159c0707479` and rejected this Chat base before collecting tests. Its guard was preserved. No legacy fixture was regenerated.

## Follow-up implementation and review

Four implementation agents covered jobs, Connect, webhooks and recovery. The independent review prioritized session termination during failures, interrupted uploads, lossless sync payloads, migration integrity, external identity preservation and browser refresh. The combined checks cover the following changes.

- **Database.** Version 2 appends new tables and upload publication state, retaining the original checksum. The fixture upgrades a populated version 1 database with two pools. It checks preserved identity, altered migration refusal, concurrent workspace changes, lossless NUL and split-surrogate payloads through pull, winner selection and snapshot, plus shared workspace polling with per-subscriber authorization. The watcher reads the head and roles together in one statement per active workspace per poll, replacing a transaction per tab. The default workspace lookup holds the user row and reads memberships without taking a workspace lock. The concurrency fixture covers default lookup during a switch and retirement.
- **Sessions.** The SSR fetch forwards only the selected provider's rotating credentials. Explicit logout clears local cookies during outages. Rejected refreshes cannot erase another account’s pointer. The local Chromium fixture removes the access cookie before navigation, opens a second desktop tab and checks account state, then removes the access cookie again after the reuse window. Both tabs refresh and fetch authorized sync snapshots. The HTTP tests also ban a synthetic account after sign-in and check access expiry and logout. Unit fixtures cover outages and account replacement.
- **Files and recovery.** Four verification slots per server process bound simultaneous reads. Stored and published are separate states. The CLI tests include an interrupted upload before PUT, private unpublished bytes, published and retained originals, verified hashes, damaged archives, occupied targets, history rotation and receipt replay. They restore to fresh databases and verify sign-in against the same preserved local Auth service. They reject missing identity mappings, mixed storage or populated operational state. The provider expires only stale snapshots and expired unused intents. See [recovery limits](../../../or3-provider-supabase/RECOVERY.md).
- **Optional persistence.** Jobs use scoped admission and lease checks and the canonical sync ledger. Connect tests race approvals, claims and revocation. Webhook tests use database claims and observe post-commit hook dispatch in process. None of these checks sends a model request, provisions a relay or delivers to a remote webhook. See [jobs](../../../or3-provider-supabase/JOBS.md), [Connect](../../../or3-provider-supabase/CONNECT.md) and [webhooks](../../../or3-provider-supabase/WEBHOOKS.md). The packed server uses an empty database for the job and webhook workers. Authenticated HTTP checks verify the empty webhook list, missing admission lookup, and PostgreSQL sync event stream. The mixed PostgreSQL stack also returns an authorized event stream.

The six primary sibling checkouts stayed read-only. The initial workspace attached only Chat. Three isolated provider worktrees were added for the later fixes below. The new package consumes the connected toolchain directly. Existing standalone tooling, deployable packages and release pins stay intact.

## Follow-up provider fixes

The filesystem, SQLite and Convex changes are on individual worktrees on branch `fix/isolated-provider-contracts-macos-1231`. They are independent of the installed npm versions used by the staging image.

- Filesystem passed 213/213 on macOS and Linux arm64. Darwin's synthetic directory descriptors could pass a shallow check but fail traversal. The adapter now uses the open directory’s device and inode through the volume view and verifies the resulting directory identity. After removal, APFS may retain a nonzero link count on an open directory. The absence check uses the pinned view and still refuses a renamed or substituted directory. Linux retains the descriptor and link-count checks. The final macOS run used the isolated filesystem worktree. Linux used the patched sources mounted read-only.
- The Chat contract generator now includes direct namespace member calls used by the Convex inbox plugin and preserves the inbox registration declaration. The SQLite and Convex fixtures were regenerated. Both pass `provider-host-contracts:check` with explicit worktree roots. Clerk, filesystem and S3 still pass. This does not alter SQLite's separate pinned historical fixture.
- All three patched release configurations passed TypeScript checks using a read-only compiler overlay. The focused generator and compatibility tests passed 32/32. Changed script lint passed. The four local Supabase recovery checks passed again, including real password sign-in with a preserved subject after restore. Temporary CLI containers, networks and volumes were checked for removal.

## Local browser checks

Chat's full non-live run passed 12,162 tests across 1,143 files, with 14 tests skipped. The focused compatibility suite passed 26 tests. These totals overlap. The provider unit run passed 19 tests and left two opt-in tests to their dedicated harnesses.

All accounts, workspaces and file contents were synthetic. The installed Chat packages ran on loopback. Chromium covered both a narrow mobile viewport and desktop. The production-mode smoke check created a Basic Auth account and a document through the UI, then reloaded the page and verified the title and Unicode body. The other journeys used automated Chromium.

- Basic Auth, SQLite and filesystem storage passed all six offline and sync recovery journeys. These included closing a tab offline, losing an acknowledgement after commit, retry and discard, and recovery with an evicted cache.
- Eleven Basic Auth checks passed in three batches with the local model fixture. Six desktop and administration checks, four mobile checks and an isolated invitation race verified signed-out restrictions, invite admission, credential-first recovery, and refusal of accepted invite replay. No model catalog 502 was logged in these final runs.
- All 16 scenarios in the separate SQLite fault journey passed. Coverage included malformed and oversized records, old clients, recovery after a database restore, quarantining unsent changes from the previous history, and health checks after restart. There were no unexpected server exits.
- The filesystem and S3 adapters each passed four file backup journeys with Basic Auth and SQLite. Both restored three 2 MiB files, retained references and Trash, preserved the source, restarted the server, reloaded the browser and rejected a truncated archive. Both covered interrupted uploads and legacy migration. S3 used an isolated MinIO bucket on loopback. Bucket versioning and hosted S3 were outside this run.
- Basic Auth with the local Convex backend for workspaces and storage passed seven journeys. They covered viewer permissions, artwork, webhook destination errors, sign-in and registration retry, queued uploads and original file preservation. Two initial checks looked for a sidebar button while the full-page lock was active. The repeat used the intended sidebar layout and the original assertions.
- All eight combinations of Basic Auth or Supabase Auth, SQLite or PostgreSQL, and filesystem or Supabase Storage passed against one built Nitro server bundle. Each combination had its own server process. Chromium checked rejection of a wrong password, mobile login, desktop reload without the access cookie, two-tab session and sync, authenticated transfers, a second-tab pull, logout and denial of the next request from the other tab. The four Supabase Auth cases waited beyond the refresh reuse interval, checked simultaneous requests, denied a second account access to the first workspace and file, and verified ban handling. All eight HTTP runs checked backup contents. The CLI confirmed cleanup of its containers, networks and volumes.
- The compatibility matrix now checks the actual runtime module list for each supported stack, including local-only mode. It reads and imports each mandatory package once. Transfer-disabled provisioning is checked for all eight role selections. The HTTP and browser clients share the same storage assertions. Browser transfer checks use the active tab’s cookies and the application endpoints.

The sign-in fixture previously logged intermittent HTTP 502s when loading the model catalog. The test server now provides an empty paginated model list on loopback and rejects unexpected requests. This isolates the sign-in checks from model service availability. It does not verify a live model provider. The replacement-invite case intentionally logs a provisioning refusal for the revoked invitation before recovery.

The combined sign-up run hit Basic Auth’s limit of ten registrations per minute. Tests expecting an invalid-invite refusal then received HTTP 429 before invite validation. Separate the desktop, mobile and replay cases as below to give each its own database. The normal quota and the HTTP 403 assertions remain active.

For the eight combinations, use the provider README's `bun run test:browser` command after the optional SSR build. For Convex, use a disposable loopback sandbox from `scripts/test/create-workspace-convex-sandbox.ts`, Basic Auth with the sidebar, Convex sync and storage, and the admin E2E harness with temporary paths. Against that fixture run `node_modules/.bin/playwright test tests/e2e/or3-cloud-auth.spec.ts --workers=1 --retries=0 --trace=off --grep 'workspace cloud profile (prevents viewers|distinguishes queued|preserves catalog|reports and retries|protects start screen|explains rejected)'`.

Run the following separately from Chat, with the normal installed providers and disposable test settings. For S3 add `--s3` to the backup command only with an isolated test endpoint, bucket and credentials. The local MinIO fixture used a random loopback port, path-style requests, server CORS, a temporary filesystem and an empty bucket. Stop only that fixture after the run.

```sh
node scripts/compute/heavy-lock.mjs -- bun run test:full --maxWorkers=2
node scripts/compute/heavy-lock.mjs -- bun run test:e2e:sync:cloud
node scripts/compute/heavy-lock.mjs -- bun run test:e2e:sync:fault
node scripts/compute/heavy-lock.mjs -- bun scripts/test/run-file-backup-cloud-e2e.ts --grep-invert 'versioned storage'
node scripts/compute/heavy-lock.mjs -- bun run test:e2e:sign-in-gate --grep 'signup preflight rejects' --output test-results/provider-invite
node scripts/compute/heavy-lock.mjs -- bun run test:e2e:sign-in-gate --grep 'desktop .*?(completes invite-only|signed-out send|signed-out empty chat)|ordinary sign-in finishes|instance admin controls' --output test-results/provider-desktop
node scripts/compute/heavy-lock.mjs -- bun run test:e2e:sign-in-gate --grep 'mobile .*?(completes invite-only|signed-out send|signed-out empty chat)' --output test-results/provider-mobile
```

## Reproduce

Run from a prepared isolated Chat checkout. Use matching local provider sources and synthetic credentials only. These commands reproduce the Chat test selections.

```sh
node_modules/.bin/vitest run --maxWorkers=2 tests/unit/provider-compatibility-matrix.test.ts tests/unit/nuxt-config-static-provider-boundary.test.ts tests/unit/or3-cloud-{config,wizard,wizard-phase1}.test.ts shared/cloud/wizard/__tests__ shared/config/__tests__/application-plan server/plugins/__tests__/validate-providers.test.ts server/auth/__tests__/session server/api/sync/__tests__ server/api/storage/__tests__ server/api/workspaces/__tests__/backup.get.test.ts app/composables/auth/__tests__/confirmClientSignedOut.test.ts server/storage/gateway/__tests__ app/core/storage/providers/__tests__
node_modules/.bin/vitest run --maxWorkers=2 server/sync/gateway/__tests__ server/auth/__tests__ server/admin/config/__tests__ server/wizard/__tests__ server/plugins/__tests__/sync-maintenance.test.ts shared/sync/__tests__ app/utils/chat/__tests__/cloud-attachments app/core/storage/__tests__/transfer-recovery server/utils/storage/__tests__ server/utils/background-jobs/__tests__ server/utils/webhooks/__tests__ server/connect/__tests__ server/connect/store/__tests__ app/composables/auth/__tests__
bun run test:integration tests/integration/nitro-storage-profile.test.ts tests/integration/or3-cloud-wizard-dry-run.test.ts
bun --no-install scripts/release/check-provider-version-drift.ts
node scripts/compute/heavy-lock.mjs -- bun run type-check
node scripts/compute/heavy-lock.mjs -- bun run generate:static
```

In each existing sibling run `bun run type-check:standalone` and `node_modules/.bin/vitest run --no-cache --maxWorkers=1`. Point `OR3_CANONICAL_HOST_ROOT` at Chat where supported. Filesystem and S3 resolve the adjacent Chat directory, so their after checks used temporary config files redirecting only the host path to the bound worktree. The SQLite standalone suite uses its pinned snapshot. From Chat check the existing generated contracts with `bun --no-install scripts/generate-provider-host-contracts.ts --check /absolute/path/to/provider`.

For the default SSR build, set `SSR_AUTH_ENABLED=true`, `OR3_AUTH_PROVIDER=basic-auth`, `OR3_SYNC_PROVIDER=sqlite`, `NUXT_PUBLIC_STORAGE_PROVIDER=fs` and `OR3_STRICT_CONFIG=false`. Set fresh random values for `OR3_BASIC_AUTH_JWT_SECRET`, `OR3_BASIC_AUTH_REFRESH_SECRET` and `OR3_STORAGE_FS_TOKEN_SECRET`. Use fresh temporary paths for both databases and the filesystem root. Run `node scripts/compute/heavy-lock.mjs -- bun run build`. The baseline required these secrets. For the optional build follow the provider README. Verification unpacked the npm tarball and its driver into worktree dependencies to avoid changing the host manifest or lockfile.

Run the [provider commands](../../../or3-provider-supabase/README.md) after installing the built package and building the optional server. The browser and recovery commands both require Docker Desktop and the local Supabase CLI. Run them separately. The recovery proof has a different project ID and port range.

The Linux filesystem check used a temporary dependency directory with its own manifest. The source directories and Chat aliases were mounted read-only. From Chat on Apple silicon with a local `node:24` image, set `FS` to the absolute filesystem provider directory and use the following fixture. Remove only the new dependency directory after the check.

```sh
fixture=$(mktemp -d)
printf '{}\n' > "$fixture/package.json"
npm install --prefix "$fixture" --ignore-scripts --no-audit --no-fund --os=linux --cpu=arm64 --libc=glibc \
  vitest@4.0.18 vite@7.3.1 jsonwebtoken@9.0.3 h3@1.15.5 pathe@2.0.3 esbuild@0.25.12 rollup@4.57.1 zod@4.6.7 lru-cache@11.6.4
(cd "$fixture" && npm pack --ignore-scripts @oven/bun-linux-aarch64@1.3.14 && \
  tar -xzf oven-bun-linux-aarch64-1.3.14.tgz --strip-components 1 package/bin/bun)
node scripts/compute/heavy-lock.mjs -- docker run --rm --pull never --network none --cpus 2 \
  -v "$fixture/bin/bun:/usr/local/bin/bun:ro" -v "$fixture/node_modules:/w/node_modules" \
  -v "$FS/src:/w/fs/src:ro" -v "$FS/test:/w/fs/test:ro" \
  -v "$FS/vitest.config.ts:/w/fs/vitest.config.ts:ro" -v "$FS/package.json:/w/fs/package.json:ro" \
  -v "$PWD/server:/w/or3-chat/server:ro" -v "$PWD/shared:/w/or3-chat/shared:ro" \
  -v "$PWD/types:/w/or3-chat/types:ro" -v "$PWD/node_modules/@or3/plugin-sdk:/w/or3-chat/node_modules/@or3/plugin-sdk:ro" \
  -v "$PWD/packages/plugin-sdk/src:/w/or3-chat/packages/plugin-sdk/src:ro" \
  -w /w/fs node:24 node ../node_modules/vitest/vitest.mjs run --no-cache --maxWorkers=1
```

## Limits and rollback

Keep this local and experimental. Transfer verification buffers up to 50 MiB. Receipts, history and consumed quota can accumulate. No generation enrollment, destructive reclamation, managed restore, external identity erasure, direct browser transport, signup/reset flow, inbox, background media, durable delegation or browser tool handoff is supplied. Recovery refuses populated jobs, Connect and webhook state. Authentication must be preserved separately. Webhook enqueue follows commit and a crash between them can lose an event. External service interoperability, long-duration workloads and production operation remain unqualified.

Stop the test process, restore the previous environment, provider metadata and dependencies, rebuild and restart against the original stores. Changing IDs never migrates data. Use an isolated new local project for each run. The runner checks loopback addresses and uses short, unique project IDs because CLI 3.8 truncates long resource names. Never stop another project or reset a shared database.

## Follow-up qualification of the expanded source provider

The optional provider still uses one Nuxt module and a single direct runtime dependency, `postgres`. The source tree grew from 42 to 68 files as the account flows, transfer modes, service stores and recovery support expanded. Its Nuxt entry grew from 26 to 31 lines. No provider SDK was added to Chat. The packed build contained every runtime file, without test cases, deployment settings or fixture data.

- **Browser matrix.** Ran all eight choices of Basic Auth or Supabase Auth, SQLite or PostgreSQL, and filesystem or Supabase Storage in local Chromium. Verified mobile sign-in, rejected credentials, desktop session refresh, two-tab sync, file integrity, sign-out and subsequent denial. The Supabase journeys also checked configured versus hidden OAuth buttons, the registration and recovery forms, password settings, access after a ban, and a second user's workspace and file denial. The browser client uses the ordinary gateway path.
- **Full-stack HTTP.** An additional all-Supabase run checked signup, local confirmation and reset codes, password change, both PKCE authorization URLs, direct upload of a file over 1 MiB, byte verification, replay, rejection of corrupted staging content, an attachment download and a workspace export. No external OAuth redirect or mailbox delivery was exercised.
- **Database.** A populated migration-1 store upgraded under concurrent startup. The final browser run included 256 synthetic pushes in groups of 32 across two pools, with 128 retries. Exactly 128 ordered changes were read back. Local p95 was 54 ms per push. This is a small contention check on the development Mac. It cannot predict hosted capacity. The same fixture checked the notification wakeup, safe fallback polling, history compaction, damaged-record evidence, held writes, reviewed repair, connection rotation, rate counters, inbox claims, browser handoff and media identity.
- **Recovery.** The local CLI drill imported an archive with the migration-2 change log and read its original edit through sync. It also verified a preserved Auth subject, a separate disposable subject's password proof and repeat erasure, settled jobs without dispatch credentials, disabled webhook registrations, private template media and retained originals. The full deletion worker still requires the qualified SQLite and versioned S3 pairing.
- **Packaging.** A local container used the cached Node 24 slim base with networking disabled, read-only root and temporary scratch space. Readiness, signed-out session and configured OAuth options passed. This check did not use the managed deployment system or external network services.

The final run passed 1,016 focused Chat tests with three skips across 76 files. The provider passed 38 unit tests. Its two opt-in database cases ran in their own CLI fixtures. The connected provider and Chat type checks, changed Chat lint, SSR build and whitespace checks passed. For Chat's strict type check, use the same provider selectors as the SSR build. Running without the selectors requests the default Clerk and Convex credentials.

Reproduce with the [provider guide](../../../or3-provider-supabase/README.md). Use the source checkout for operator scripts. Supply `--screenshots` to `node scripts/local-check.mjs --browser` for empty sign-in forms at 390 and 1440 pixels wide. Screenshots are ignored by Git. Keep all hosted, production and managed-release qualification separate.
