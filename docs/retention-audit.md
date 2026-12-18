# OR3 Cloud retention audit

**Decision, 2026-12-13 — keep automated erasure disabled for SQLite with S3.**
The ordinary S3 adapter cannot safely reclaim existing objects. The Hippius
probe tests deletion of disposable objects and exact historical versions.
Customer deletion also requires OR3 to prevent a competing upload or restore,
preserve other owners' references and prove the fate of recovery copies.

## Run the offline audit

Use the repository's pinned Node and Bun versions and installed dependencies.
Both Bun entry points use Node with the `tsx` loader. Neither command below
needs a running app, network credentials or a live volume.

```sh
bun run audit:retention --input scripts/audit/retention/example.json --as-of 2026-12-13T12:00:00Z
bun run audit:retention --sqlite-snapshot /private/audit/sync-copy.sqlite --as-of 2026-12-13T12:00:00Z
```

- **JSON projection.** Start with the synthetic example. For an authorized
  sanitized export, follow `scripts/audit/retention/policy.ts`. Assign one
  snapshot-local ordinal per distinct physical target after resolving copies
  and references. Omit identifiers, content, paths, URLs and credentials.
  Supply authoritative times, the proposed rollout time and matching
  entitlement and notice revisions. A local Trash timestamp alone cannot
  establish server acceptance. Use `legacy` for ordinary S3 objects and
  `unknown` for missing evidence. A passing endpoint test cannot justify
  marking a target `qualified`. Use UTC Unix milliseconds except for the
  explicit `accepted_seconds` variant. A zero allowance end means no such
  coverage. Supply `billing: null` if billing evidence is missing. The input
  limit is 16 MiB and 20,000 unique targets per run.
- **Recovery clocks.** Scheduled cancellation leaves paid access intact.
  Existing Trash gets a full 30 days from rollout. A late initial warning
  starts a new 30-day recovery window. Late reminders preserve seven days and
  one day respectively. The later applicable deadline governs each target.
  If billing is uncertain or required delivery evidence is missing, the
  projection excludes the target even when its Trash deadline has passed.
  This prevents underestimating a possible overlapping recovery period.
- **SQLite inventory.** Use an isolated, consistent, checkpointed copy of the
  sync database created through an approved backup procedure. Never point this
  at a running database or copy a live main file while ignoring its WAL. If
  the driver cannot open an encrypted copy, stop and use a sanitized projection.
  The reader requires the current 39-entry migration history from
  `scripts/docker/backup-inspect.mjs` and refuses symbolic links, hard links,
  WAL, SHM and rollback journal sidecars. It cannot detect an omitted WAL.
  Keep any copy private and record its expiry. The retained ledger, generation
  states and upload counts can overlap. Never sum them into a second usage
  total. A missing verified head requires investigation. This mode cannot
  establish Stripe state, vault contents, physical S3 usage or object deletability.
  Shared counts cover retained targets in active workspaces with another
  member. Soft-deleted workspaces have their own target count.
- **Interpretation.** Keep the source revision, snapshot time, audit time and
  coverage with each report. Compare known bytes and unknown sizes separately.
  Exclusion reasons may overlap. A projected deadline is a simulation of a
  proposed policy. No output authorizes deletion, sends notices or adjusts quota.

At the example timestamp, the three synthetic targets total 9,216 known
bytes plus one unknown size. Two targets are excluded. One is recoverable
until January 9, 2027 at 00:00 UTC. None is due. The example models a
hypothetically qualified target and makes no claim about a deployed provider.

Run `bun run test:scripts retention-audit` for the clock boundaries, notice and
ownership cases, output redaction and a disposable, fully migrated SQLite
fixture. The integration test verifies that the audit leaves the database
byte-for-byte unchanged and creates no sidecars.

## Test the S3 endpoint separately

This opt-in network test creates and removes real fixtures and may incur
provider charges. Use a dedicated test account with no access to customer
buckets. Keep the private environment file outside the repository. Provide
`OR3_STORAGE_S3_ENDPOINT`, `OR3_STORAGE_S3_REGION`,
`OR3_STORAGE_S3_ACCESS_KEY_ID` and `OR3_STORAGE_S3_SECRET_ACCESS_KEY`.
For Hippius, see the [S3 setup guide](../public/_documentation/cloud/provider-s3.md).
The probe generates new bucket names. Never supply a customer bucket as a
fallback when bucket creation is denied.

```sh
bun run test:e2e:s3-deletion:protocol --env /private/audit/disposable-s3.env
```

The probe creates four isolated buckets in sequence. Each run has its own
private `output/hosted-billing/s3-deletion-<runId>/receipt.json`. It records
the random bucket name before each create request and checkpoints the
outcome after cleanup. The file uses mode 0600 inside a 0700 run directory.
The probe replaces each receipt atomically. A failed checkpoint stops new
requests for additional fixtures. Use a private checkout with operator-owned
output directories and no symlinks or shared write access.

Treat `output/hosted-billing/s3-deletion-protocol.json` as a convenience
copy. Confirm the printed run ID and timestamps match a finished receipt.
A failure before initialization can leave a previous copy in place.
Check each cleanup result and `legacyReplay.outcome` even when `success`
is true. A completed experiment can demonstrate that replay is unsafe.

An interruption can leave an incomplete receipt and a directory named
`output/hosted-billing/.s3-deletion.lock`. Check that no probe is running,
review the run-specific receipt and reconcile the recorded fixtures in the
test account. A name recorded before creation alone cannot prove ownership.
Only after this review should the operator remove the empty lock directory
and retry. Preserve incomplete receipts until reconciliation is complete.

| Evidence | Conclusion permitted |
| --- | --- |
| Basic write and read, then deletion, immediate and delayed HEAD/GET absence and listing, with an independent control still readable | The tested current object became inaccessible through these API calls over the observation interval. |
| Distinct versions, verified signed checksums and conditions, exact historical deletion, surviving retirement object, version listing and rejected replay of the original successful signed PUT | The tested versioned operations behaved as required. The live adapter and the SQLite pairing still need qualification. |
| Previously signed unconditional PUT replayed after deleting a legacy key | `recreated` proves a still-valid upload can undo deletion. A single `rejected` observation cannot guarantee future replays will fail. Treat `inconclusive` as unverified. Keep legacy cleanup blocked in all three cases. |
| Multipart abort, no pending upload, rejected completion and a surviving independent control | The tested upload could be aborted. Require separate tests for concurrent completion, late parts and interrupted recovery before relying on this path. |
| Failure, timeout, incomplete listing, unsupported API or access denied | Record the failing operation and status. Lack of permission cannot establish that the service lacks the feature. Do not treat HTTP success on DELETE alone as removal. |
| Unconfirmed fixture cleanup | Stop repeated runs. Reconcile only the recorded random fixture names and versions against test-account creation evidence. Escalate unknown ownership or leftover versions. Never sweep a prefix or shared bucket. |

The endpoint probe cannot verify backend media destruction, replication,
retention locks, backup expiry, competing multipart completion or every concurrent
writer. Exclude those cases until separately tested.

### Exercise the installed provider pair

Run the provider's opt-in integration suite in an isolated checkout of the
matching `or3-provider-s3` source with its test dependencies installed. This
also creates real disposable buckets. Use absolute paths and point both
artifact roots to the host's installed packages so the harness exercises the
reviewed pair. Start in the OR3 Chat checkout.

```sh
host_root="$(pwd -P)"
(
  cd /path/to/or3-provider-s3 || exit 1
  OR3_GENERATION_TEST_ENV=/private/audit/disposable-s3.env \
  OR3_PROJECT_HOST_ROOT="$host_root" \
  OR3_S3_ARTIFACT_ROOT="$host_root/node_modules/or3-provider-s3" \
  OR3_SQLITE_ARTIFACT_ROOT="$host_root/node_modules/or3-provider-sqlite" \
  bun run test:e2e:generations
)
```

Review `output/generation-qualification.json` in the provider checkout for
skips, failures and interrupted cleanup. Record the tested revisions and
verify fixture removal independently. The suite constructs the generation
path explicitly. It does not change the adapter selected by a running host.
Require browser transfer, backup, restore and restart tests before activation.

## Source inventory

Baseline `e1355424c`, OR3 Chat 0.1.148. `package.json` and `bun.lock` pin
SQLite 0.0.37, S3 0.0.19, `@or3/secrets` 0.1.3, Basic Auth 0.0.23 and
Clerk 0.0.14. Provider paths below are relative to each installed package's
`dist/runtime/server/`. These are source observations. Deployment details
require independent verification.

| Scope and authority | Current behavior and evidence | Required removal or preservation check |
| --- | --- | --- |
| Identity and shared workspaces | `server/auth/session.ts` resolves provider identity to an internal user. `server/api/workspaces/[id].delete.ts` calls SQLite's `auth/sqlite-auth-workspace-store.js`. The owner operation sets the workspace deletion flag and changes affected active-workspace selections. | Verify the actual auth provider, sessions, cached identities, invitations, memberships and Connect credentials. Remove only the individual's access in someone else's space. Require accepted ownership transfer or separate shared closure review. Verify old sessions and jobs cannot recreate access. |
| Chats, documents and independent copies | `app/db/threads.ts` soft deletion leaves messages. Hard deletion has branch safeguards. `app/db/workspace-files.ts` stores Trash state in post metadata. `app/db/message-files.ts` manages links. | Check message and post edges, branches, revisions, copied attachments and live metadata. A removed link or cached reference count cannot prove an object is unused. |
| Canonical SQLite sync and derived copies | SQLite `db/migrations/` 002, 006, 028 and 036 cover materialized rows, change payloads, tombstones, snapshot items, device cursors and history incarnation. `sync/history-gc-policy.js` gates history pruning. | Verify content absence across rows, snapshots, replay and indexes with a synthetic canary. Preserve continuous cursor recovery. Test old clients, pending writes and snapshot refresh. History pruning alone gives no per-item deadline. |
| Devices and exports | `app/utils/logout-cleanup.ts`, `app/utils/workspace-db-logout.ts` and `app/utils/cloud-workspace-backup.ts` handle local caches and archives. Workspace backup can preserve Trash metadata. | Keep independent local work on cancellation. Explain sign-out cache deletion. Check offline queues cannot silently republish cleared content. Inventory operator-held exports separately from user downloads. |
| Background work and integrations | `server/utils/background-jobs/store.ts` selects memory or a registered provider. SQLite migrations 009–016 and 017–021 include Connect state, job history, receipts and usage. | Inspect every worker, queued output, plugin cache, connector grant and external processor. Revoke access and drain or fence writers before claiming absence. Confirm processor-held copies separately. |
| Billing and support | `packages/hosted-billing/runtime/server/` contains `config.ts` (separate billing SQLite), `store.ts` (accounts, events, trial hashes, reviews and actions), `entitlement.ts` and `service.ts` (access and Stripe reconciliation). | Reconcile the correct product, mode, open checkouts, renewals, grants, pauses and disputes. Cancellation does not erase a workspace. Retain only documented accounting, dispute or eligibility evidence with restricted access and review dates. |
| Credentials | `server/secrets/registry.ts` lists metadata within a known scope and deletes by expected revision. `server/secrets/openrouter.ts` and `openai.ts` use account-level keys. | Enumerate account, workspace and consumer scopes, including disabled plugins, before removing lookup records. Verify revocation and re-list without resolving plaintext. Preserve shared keys. An incomplete scope catalog blocks completion. |
| Administrative records and logs | `server/admin/activity/journal.ts` writes operation intent and outcome to a private journal. Billing has its own audit records. | Inventory application, proxy, crash, observability and support copies. Minimize identifiers, assign purpose, reviewer and expiry. A local admin journal cannot by itself prevent an old backup from restoring erased content. |

### Why a successful raw delete cannot unlock cleanup

1. **Ordinary S3.** `server/api/storage/delete.post.ts` checks canonical live
   metadata and reference edges, then requires matching provider coordination.
   S3's `plugins/register.js` installs `storage/s3-storage-gateway-adapter.js`.
   That adapter refuses an existing payload or commit marker with HTTP 503.
   `server/api/storage/gc/run.post.ts` also requires coordination. Its retention
   setting cannot enable physical cleanup. Reusable keys and outstanding signed
   uploads require an exclusive migration or a separately proved removal path.
2. **Immutable generations.** The separate S3 `storage/s3-generations.js` and
   `storage/s3-generation-gateway.js` require an immutable version, permanent
   retirement marker and canonical claim. Preserve the marker against lifecycle
   expiry. Verify exact removal before releasing retained bytes once. The
   registered legacy adapter does not enroll existing objects. Review provider
   integration and pin changes before shipping any new capability.
3. **Existing maintenance.** `server/plugins/storage-retention.ts` rotates one
   selected workspace hourly per process, up to 100 configured IDs.
   `server/utils/storage/reclamation.ts` and
   `server/api/admin/storage/candidates.get.ts` use seven days and batches of
   25 for managed generations. Inspection can succeed without cleanup support.
   Keep `OR3_STORAGE_RETENTION_WORKSPACES` unchanged during this audit. A new
   recovery promise requires reconciling automatic and manual paths first.

## Recovery and release gates

| Recovery source | Evidence still required |
| --- | --- |
| SQLite sync, billing, optional auth, vault, WAL, journals, temporary files and free pages | Record driver and encryption boundary, verify consistent snapshots and test residual content after checkpoint and recovery. Distinguish logically absent rows from storage sanitization. |
| Managed backups and exported archives | `packages/or3-cloud/src/backup/retention.ts` defaults to five backups per category with protected exceptions. Count limits cannot bound age. [Deployment operations](../public/_documentation/cloud/deployment-operations.md) excludes managed S3 recovery. Verify the actual external process, manifests, copies and oldest restorable date. |
| Vault backups and key custody | [Secret store operations](../public/_documentation/cloud/secret-store.md) distinguishes live vault preservation from separate encrypted vault recovery. Rehearse revocation replay after loss of custody. Verify backup age independently of key rotation. |
| VM snapshots, incremental chains, machine images, offsite copies, S3 versions and replicas | Obtain operator evidence for each destination, retention lock, legal hold, lifecycle and last recoverable copy. Missing evidence blocks an expiry commitment. |

Before any destructive phase, record the actual image digest, provider
versions, deployment profile, sign-in path including Google if enabled,
Stripe mode and Managed Payments flag, worker count, cleanup settings and
backup coverage in a private operator record. Do not capture secret values.
Require a restore rehearsal isolated from traffic, email, sync and billing,
with independently durable deletion decisions replayed before reopening.
Verify that an erased canary stays absent and an unrelated control survives.

Review proposed recovery and backup windows, existing-user protection,
notice delivery and minimum warning periods, shared-space decisions,
continuing charges after a Cloud-only clear, account cancellation and refund
handling, scoped holds and incident ownership before changing any contract.
Unverified items stay blocked. This audit changes no retention policy.
