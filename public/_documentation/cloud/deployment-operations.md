# Deployment and Operations Guide

Operational runbook for OR3 Cloud SSR deployments. For the managed profile,
the current backup inspection profile uses SQLite `0.0.39` and filesystem `0.0.20`.
It accepts the current complete history through `039_background_job_controls`
and earlier complete histories ending at 024, 026, 028, 029, 031, 032, 033, 036, 037, or 038. An incomplete or
unknown history is refused; see [SQLite operations](/documentation/cloud/provider-sqlite).

The experimental `clerk-sqlite-s3` image build profile is not yet supported for
managed deployment. Its image includes experimental S3 inspection helpers;
they do not certify managed backup and restore until recovery is integrated and
qualified.
The managed backup, update, restore, and rollback paths also refuse this profile
before creating a safety snapshot; a database-only snapshot is not an S3 backup.
An older schema-1 snapshot whose saved configuration selects S3 is preserved but
is not listed as a verified recovery point or accepted for export and restore.
Restore refuses a filesystem/S3 provider change and an S3 key-prefix mismatch;
for S3 configuration it preserves the current deployment's target settings and
credentials. These guards do not enable or certify S3 recovery.

For the supported filesystem profile, backup and the safety snapshots used by
update, restore and rollback inspect the existing app and managed vault
containers. They refuse mismatched startup settings or vault connections,
uncaptured mounts, temporary overlays outside `/tmp`, and volume subdirectories.
If a container or vault custody is missing, preserve the existing data and
backups for a separate recovery procedure; creating empty vault volumes does
not restore saved credentials. Start, restart, credential reset, and recovery
refuse unsupported provider selections under legacy managed state, which cannot
record a Clerk/S3 profile. These checks include saved and resolved Compose
settings where the operation may recreate the app; they require real-Docker
qualification.

## Start with the right operator

For each new stable release, GitHub Actions verifies the tagged commit is in
`or3-cloud` history or on the protected branch used for qualification. It uses
the receipt and CLI tarball from the successful candidate run for that commit
to promote the exact application and operator image digests.

For managed installations, follow [Set up Cloud](/documentation/cloud/setup) and the canonical [installation guide](https://github.com/Saluana/or3-chat/blob/or3-cloud/docs/installation.md). The fixed profile owns its image, generated configuration, and persistent volume. Optional provider configuration belongs to the [source path](/documentation/cloud/configure), not a partial environment recipe copied into a managed installation.

Use [Updating OR3](https://github.com/Saluana/or3-chat/blob/or3-cloud/docs/cloud-updates.md) for update procedures. Ordinary application updates and stable release publication follow different workflows.

## Routine verification

Run `npx @or3/cloud doctor` and `npx @or3/cloud status` from the managed deployment directory. After an update or recovery, repeat the [two-browser verification](/documentation/cloud/setup#verify-the-deployment): login, conversation sync, a previously uploaded file, and workspace switching.

Before a recovery experiment, retain a verified backup and its separate authentication key. Restore and rollback can replace newer data; review the recorded snapshot and intended result before confirming either. A backup on the same disk does not protect against disk loss.

The restore reader refuses archives missing either managed database or a blob
paired with a canonical committed filesystem sidecar. It preserves uncommitted
uploads and generation artifacts. These checks do not audit every database
reference. Before app startup, restore also verifies both extracted databases
with the restored image's native SQLite driver in a network-denied helper.
A failure follows safe pre-start snapshot recovery; failed recovery keeps the
journal and requires an explicit retry. For attachments,
if both a referenced blob and its sidecar are absent, structural
restore can still succeed while attachment download returns 404. Always verify
a previously uploaded original after restart; deep health alone cannot prove
attachment completeness.

Restore preflight measures free bytes on the actual managed data filesystem and
adds only allocated blocks it can reclaim by clearing that volume. Large sparse
files do not supply their logical size as free capacity. Backup payload sizes
remain logical bytes because extraction can expand sparse contents. Keep the
required reserve and free space available before retrying a capacity refusal.

## Credential reset

Older Cloud installs may still share one password between the app owner and `/admin`. An update preserves existing passwords. In the deployment directory, set `VERSION` to the exact installed Cloud version, then run:

```bash
npx --yes "@or3/cloud@$VERSION" credentials reset --yes
```

Enter two distinct passwords. For unattended use, pass `--owner-password-file` and `--admin-password-file` with separate owner-only files. The operator restarts the deployment and revokes app and admin sessions. Save the passwords separately and verify both logins after the reset. If a reset is interrupted, use the exact same CLI version to run `recover` before retrying.

## Monitoring and Health Checks

- Liveness/readiness endpoint: `GET /api/health`
- Deep checks: `GET /api/health?deep=true`
- The managed container probe requires read/write access to `/data`, opens the
  sync SQLite file and, for Basic Auth, the auth SQLite file read/write, and
  checks the reported provider identities. A green HTTP status alone cannot
  hide a provider mismatch or database-open failure.
- Managed backups include an authentication tag bound to a deployment-local
  key as well as checksummed Compose/Caddy assets. Restore/export rejects a
  modified or foreign archive. `update` installs the target CLI's generated
  assets atomically; failure, rollback, restore, and interrupted-operation
  recovery reinstall the matching backed-up assets.
  Backup creation journals the exact artifact before archiving, validates the
  completed artifact through the restore reader before reporting success, and
  lets `recover` remove only a journal-bound incomplete artifact. It refuses
  unsupported or ambiguous runtime auth, sync and storage overrides before
  recording a backup. Standalone
  backup and failed adoption preserve an intentionally stopped source service.
  Adoption requires the resolved source Compose profile to match its `.env`
  and the existing source container to match the authenticated published image.
  Ordinary source-built V1 deployments are not qualified. Adoption also refuses
  sources that may use a secret vault, because the source archive does not
  migrate vault custody. Those sources need a separate reviewed migration and
  recovery procedure. Sources with additional services, including Caddy, are
  also refused. Supported application encryption and API credentials
  are copied only when the source file, resolved Compose environment and
  existing container agree; a mismatch stops adoption without printing them.
  The source must use the managed admin and extension paths, the supported
  SQLite driver, and an explicit, previously used acquisition identity. Unknown
  effective application settings are refused rather than silently dropped.
  Plain recovery refuses an interrupted
  adoption because replaying its source snapshot can discard target writes;
  inspect both deployments before choosing `recover --restore --yes`.
  Docker operations are deadline-bound, daemon architecture is authoritative,
  and lifecycle rename commits fsync both content and parent directories.
  Assetless legacy restores fail with historical-release recovery guidance;
  failed asset rollback retains any recovery copies that could not be restored.
  An exact-version update must use the same package and image version, such as
  `npx --yes @or3/cloud@<exact-version> update --to <exact-version>`.
- The backup authentication key is not included in an exported archive. Escrow
  an owner-only copy of `.or3-cloud/backup-auth.key` separately in an encrypted
  secret store and restore it before using an off-host archive. Data purge is
  disabled until the CLI supports and qualifies reconstruction from an export;
  a local key alone does not establish off-host recovery.
- The canonical update procedure — including the development-image workflow used
  for routine source changes — is the repository's
  [Updating OR3](https://github.com/Saluana/or3-chat/blob/or3-cloud/docs/cloud-updates.md)
  guide. This page documents the managed runtime contract that guide relies on.
- After every deployment or update, run `npx @or3/cloud verify`. For a public
  VPS, run `npx @or3/cloud verify --public` so success requires the real HTTPS
  origin with no redirect loop. Verification covers the managed image digest,
  deep Basic Auth + SQLite + filesystem health, authenticated session and sync,
  a disposable storage write/read/delete probe, SQLite integrity and ownership,
  proxy runtime settings, and a bounded recent-log scan.
  If the owner password changed after bootstrap, supply the current credential
  with `--verification-email` and `--verification-password-file`; it is used
  only for that run. Verification requires same-origin fixed-profile storage
  grants, commits the reserved upload intent, deletes the probe, and revokes the
  temporary session in `finally`.
  Before the one-time credential handoff is deleted, verification can read its
  initial owner password directly from that protected file without restoring
  it to `.env` or container metadata.
- Managed initialization proves both account logins, persists bcrypt hashes in
  the data volume, then removes bootstrap/admin plaintext passwords from `.env`
  and recreates the container. The one-time `0600`
  `.or3-initial-credentials` handoff remains until it is saved and deleted.
  Credential reset migrates older deployments to the same password-free
  runtime metadata and removes that handoff file.
- Track HTTP rates for:
  - `/api/sync/push` and `/api/sync/pull`
  - `/api/storage/*`
  - `/api/openrouter/stream`
  - `/api/jobs/:id/*`
- Alert on repeated:
  - 401/403 spikes (auth/authorization)
  - 429 spikes (rate limits)
  - 5xx spikes

Managed updates of adopted legacy volumes rebuild data from the checksummed
pre-update archive as the hardened runtime UID. Only the volume mount root is
re-owned; the updater does not recursively change per-file ownership in place.
The previous root owner and backup remain recorded recovery material. Automatic
restoration is safe only before the target can accept writes; after target start,
review the journal and choose explicit recovery. Each mutation holds one deployment-wide
lease. Do not remove `.or3-cloud` lock or recovery files manually.

Restore and ownership recovery verify the actual Docker volume's Compose project,
data-volume role, and immutable deployment identity before changing it. A matching
volume name alone is insufficient. Missing or conflicting labels, or an
inspection failure without an explicit Docker not-found result, stop recovery
before clearing data. Inspect the recorded deployment identity and Docker
metadata; do not relabel an unrelated volume to bypass this check.

Interrupted updates recover from their authenticated `backupPath`/`backupId`
snapshot; restore and rollback operations instead recover from
`previousBackupPath`/`previousBackupId`. Recovery separates outcomes:
`recover --dry-run` explains the evidence and data-loss boundary,
`recover --finish` commits a proven completed replacement while preserving
post-replacement writes, and `recover --restore --yes` is the explicit
destructive restore that discards later writes. Plain `recover` never silently
falls back to a restore; a deployment that may have replaced data without
completion proof requires the explicit choice.

For a completed update whose only remaining recovery action is
`reconcile-handoff` with `dataLoss: false`, use the exact corrected CLI
`npx --yes @or3/cloud@0.1.129 recover --finish`, even while an older image runs.
This schedules only the recorded operator replacement. Wait until the same
CLI's `recover --dry-run` reports no pending handoff, then rerun `doctor` before
a fresh backup or upgrade. A running successor and succeeded job do not by
themselves prove that the durable receipt is verified. The helper writes its
lease and receipt under `.or3-cloud`; configuration and assets remain read-only.
Application data and the existing rollback point are preserved. Keep recovery
material if it remains pending; do not edit receipts or restore data to clear it.

`backup list` classifies every backup-store entry (`verified`,
`legacy-unsigned`, `legacy-adoption`, `unsupported`, `invalid`, `unreadable`)
instead of aborting or silently skipping. A `verified` classification means its
manifest and files passed their authentication and checksum checks; it does
not by itself prove a successful recovery. The list identifies S3 reference-only
snapshots, which depend on the original bucket and cannot be exported as recovery
copies. Managed S3 recovery remains unavailable as described above. Legacy and
suspect entries are preserved and labelled. `backup list --json` returns the
same classification as one object, including `snapshotKind` (`full`, `safety`,
or `null` for unmarked) and `recoveryArtifactsComplete`. Coverage only indicates
the required saved assets and vault archive are present; it does not certify a
restore. Retention preserves future-dated, older unmarked, and
artifact-incomplete snapshots without letting them displace current backups. It
counts fully inspected backups, safety snapshots, and S3 reference snapshots
separately, so they cannot displace one another.
Automatic retention protects the rollback point,
the pending update snapshot, and every
restore/rollback source; it defers when a suspect entry is present, and no
`--force` path can remove a protected recovery source. Legacy `adopt-source-*`
directories and pre-authentication `backup-*` archives (no `manifest.auth`)
remain unauthenticated and cannot be used by restore, recovery, or export.

An update commits its terminal state (target identity, rollback reference,
receipt, and absence of a pending operation) in one atomic write before
retention or operation-mirror cleanup. A housekeeping failure is reported as a
maintenance warning and never recreates a pending operation or rolls back a
healthy deployment; the same rule covers restore, rollback, and recovery
completion. Once an update has started the target (which may accept writes), a
failed check is not restored automatically — the journal is preserved for an
explicit `recover --finish` or `recover --restore --yes`. While any incomplete
operation is recorded, `start` and `restart` refuse so an ambiguous deployment
cannot be resurrected; `stop` and read-only observation remain available.

Restore and rollback also record `starting-target` before requesting application
startup. A startup, image/health verification, or completion-recording failure
after this boundary preserves the target and its journal because application
writes may already have been accepted. Inspect `recover --dry-run`; returning to
the pre-operation snapshot requires `recover --restore --yes` and discards those
later writes. Automatic snapshot recovery remains limited to failures before
target startup. Restore/rollback do not record the update-only target-ready proof
required by `recover --finish`.

This release is the compatibility bridge: it reads managed state schemas 1 and
2 but writes schema 1. A release qualified to write schema 2 declares that in
its package metadata and migrates only a deployment at or above the declared
bridge minimum source. A bridge CLI refuses to mutate newer-schema state and
points at the compatible exact-target CLI. Unknown future schemas are refused
before mutation. `status --json` emits a public projection that excludes
credential-reset recovery payloads and raw configuration.

## Backup progress, downtime, and recovery

Standalone `npx @or3/cloud backup` reports separate preflight, maintenance,
capture, restart, verification, and retention steps. The pending operation's
`backupProgress` in `status --json` records the last observed service and
artifact states separately; a recorded milestone is not a fresh health probe.
The JSON `recoveryPoint` field identifies the newest locally authenticated,
fully inspected filesystem snapshot with managed assets and required vault
backup. Safety snapshots, older unmarked snapshots, S3 snapshots while managed
S3 recovery is disabled, and future timestamps are excluded. It is `null` if
none can be established. A monitor can use
its `createdAt` for a freshness alert, but this field does not prove off-host
custody, vault-key availability, or a successful restore rehearsal. S3 restore
remains unavailable until its recovery path has been qualified.

The service is stopped while the complete `/data` archive, configuration, and
managed assets are captured. This includes the separate Basic Auth and sync
databases, their remaining SQLite journals/WAL files, and filesystem blobs.
After capture, a previously running service is restarted and deep-health
checked **before** archive/configuration hashing, manifest authentication, and
restore-reader validation. Those checks use only the captured files. The
reported maintenance interval covers the stop request through successful
restart/deep health, not the total backup duration. Archive compression still
takes place during downtime, so larger volumes can still take substantial time.

This is a shorter stopped-volume backup, not an online snapshot. Pre-update,
restore, and rollback safety snapshots keep the source stopped through
verification so target mutation never overlaps resumed source writes. A
standalone backup never starts a service that was intentionally stopped.

Backup verification and service recovery can fail independently:

- Verification failure means the new artifact is not a trusted restore point,
  even if OR3 has already restarted successfully.
- Restart failure does not discard a backup that passes verification. The
  diagnostic names the retained verified path and leaves recovery pending.
- Cleanup errors are reported alongside the original error. Each operation-owned
  backup directory and export receipt is reported as present, confirmed absent,
  or uninspectable; removal is never inferred from an attempted delete. A failed
  streaming cleanup also names its temporary `.partial` file.
- If interruption precedes the recorded artifact-creation milestone, recovery
  only inspects the named backup directory and export receipt. Existing or
  uninspectable paths are preserved and reported for inspection, because a
  pre-existing name collision cannot be distinguished from an interrupted mkdir.
- Retention runs after the new backup is committed. Retention failure is a
  maintenance warning and does not invalidate the backup or re-open the operation.

From the deployment directory, inspect `npx @or3/cloud status`,
`npx @or3/cloud backup list`, and `npx @or3/cloud recover --dry-run`. Inspect the
exact paths and permissions named in the error, then run `npx @or3/cloud recover`
to retry standalone-backup recovery. Recovery attempts the required service
restart independently of artifact cleanup; if either fails the operation stays
pending. If recovery cannot revalidate a previously verified backup, it leaves
the backup and its export receipt untouched. Check the reported error and fix
any read access problems before retrying `recover`. A healthy service alone
does not confirm backup integrity. Recovery preserves an intentionally stopped service.
Do not manually remove recovery locks or use an unverified partial artifact.

See the [backup consistency design](https://github.com/Saluana/or3-chat/blob/or3-cloud/docs/cloud-backup-consistency.md)
for the barriers and restore evidence required before online database-plus-file
backups can replace this stopped-volume boundary.

## Dashboard updates

For managed Linux deployments using a local Docker socket, super admins can
open **Admin → Operations → Dashboard Update** only after a disposable probe
proves the exact operator image, mount, Unix identity, and Docker socket work
together. The card invokes the same exact-version `@or3/cloud` updater as the
host CLI: it creates a verified backup and runs deep health checks. Once the
target has started and may accept writes, failed verification preserves the
journal for explicit recovery instead of automatically restoring older data. Existing deployments gain this
capability after one normal CLI update; inaccessible, rootless, and remote
Docker setups remain CLI-only.

Docker access stays outside the application container. A dedicated,
digest-pinned operator sidecar has the Docker socket and deployment-directory
mount; the web service receives only a group-restricted local Unix socket with
status, check, and exact-update operations. The sidecar disables package
lifecycle scripts, cryptographically verifies the exact Sigstore provenance
bundle, and requires this repository, the matching version tag, and
`.github/workflows/release-cloud.yml` before any privileged updater code runs.
The authenticated package pins both qualified container image digests and the
source revision in their OCI labels, so a replaced tag or cross-commit artifact
mix fails closed. A stale dashboard-owned update is recovered through its exact
target CLI; unrelated/manual work stays locked for host-side
`npx @or3/cloud recover`.
Release-check state is atomic and durable across reloads and sidecar restarts.
The web boundary validates the exact status/job schema, distinguishes an
unsupported host from an unavailable or corrupt operator, and returns HTTP 202
when an asynchronous update is accepted. The card announces asynchronous state
changes and polls active work every two seconds, with bounded connection-error
backoff and a 15-minute polling limit.
When an earlier protocol-compatible release exists, the tagged release gate
upgrades a disposable installation through the operator, verifies
concurrent-start rejection, persistence, and deep health, then exercises
rollback.
The Unix socket is limited to the deployment group, mutation requests are
rate-limited, and the operator writes a non-secret `0600` JSONL audit trail at
`.or3-cloud/dashboard-update-audit.jsonl`. Docker API write access remains
host-root-equivalent despite the sidecar's dropped capabilities and read-only
root filesystem. Treat the operator as a host-root trust component; disable
the overlay and use host CLI updates when application-process compromise must
remain outside that boundary.
`doctor` also validates the operator container image, deployment label, three
required mounts, IPC types/modes, absence of an orphaned disabled operator,
daemon-side Caddy port publication, and an actual public HTTPS 200 response.
The deployment directory is mounted at its absolute host path, matching
`OR3_DEPLOYMENT_DIR` in the shipped operator overlay.

## Logging

- Use structured logs from core error handling and background execution paths.
- Background tool/workflow logs redact token/secret/password-like fields.
- Route logs should not include raw API keys or presigned token contents.

## Scaling Guidance

- The managed Basic Auth + SQLite + filesystem profile is a single-host deployment. Sticky routing alone does not replicate its accounts, records, or files.
- Source multi-instance setups need shared canonical auth/workspace data, object storage, durable background state, and compatible rate-limit/coordination stores. Verify each provider's concurrency and locking model; do not share a local SQLite file over an arbitrary network filesystem. Memory jobs remain process-local.
- Keep viewer suppression behavior in mind: viewer state is process-local.

Managed rollback restores the authenticated immediate pre-update safety snapshot,
including when its previous image predates the offline attachment inspector.
Archive checks, native SQLite integrity and committed filesystem hashes still
apply. This preserves the recorded prior state without certifying that every
canonical attachment existed before the update. Ordinary requested restores
require the qualified target image's sync semantic inspector before live data
replacement and again on the extracted candidate before public startup. The
bounded audit checks log stamps/JSON/payloads, materialized rows, tombstones,
snapshot consistency and version counters. Payload checks include the reader's
optional fields and nullable values. Legacy snapshot revision IDs remain valid;
the known `background-tool:<64 hex>` incident ID is rejected in stored revisions
and embedded payload `op_id`. A physical SQLite integrity check or
archive checksum alone does not certify sync health. Diagnostics contain table
and rowid/server-version locators, or a primary-key-order ordinal and SHA-256 of
`JSON([snapshot_id, table_name, pk, kind])` for WITHOUT ROWID snapshot items;
The offline target bundles the runtime read classifier and schemas, including legacy message order derived from HLC and the 256 KiB payload ceiling. Complete audits containing only recoverable record faults report `degraded:true`, `healthy:false`; they return diagnostics without treating the database as fatal corruption. Ordinary restore still requires a healthy certificate. Structural faults and a counter at `Number.MAX_SAFE_INTEGER` (no version can be allocated) block certification and are not recoverable content degradation.
they never include record contents. An incomplete/resource-limited audit or an
older image without this contract refuses ordinary restore. This flow has no
isolated migration stage: it does not start public writers to attempt repairs.
Prepare a separately qualified repaired backup when required; authenticated
archive bytes are never edited to pass. Recorded safety recovery remains a
byte-preservation path and explicitly reports sync semantic health as uncertified,
even when physical checks and process health pass.

## Contributor release qualification

Stable promotion is an explicit contributor workflow. Follow the [release procedure](https://github.com/Saluana/or3-chat/blob/or3-cloud/docs/releasing.md) and its [acceptance checklist](https://github.com/Saluana/or3-chat/blob/or3-cloud/docs/cloud-release-checklist.md). Retain exact-artifact staging, backup/restore, rollback, and failure/recovery evidence; an ordinary deployment update is not a release qualification.

## Related

- [Configuration reference](/documentation/cloud/config-reference)
- [Supported combinations](/documentation/cloud/providers#supported-combinations)

### Immutable-generation restore

SQLite migrations 030–032 resume after interrupted startup by validating already-created tables, indexes and guards before continuing. Conflicting schema definitions stop the migration instead of being silently reused. Restarting after an interrupted sync-observation migration preserves the completed schema steps.

Managed restore and updates that re-extract the data volume validate generation manifests against the restored SQLite records and verify any remaining payload hashes before updating the recorded directory identities. This runs offline, after backup authentication and extraction, before application startup. Claims, removal fences, accounting and missing payloads are preserved; runtime inode checks remain enforced. A validation failure stops startup. A raw filesystem copy alone is not a supported restore for enrolled immutable generations. Cleanup activation still requires the installed-provider lifecycle qualification.

Backup preflight recognizes `fs-generation-v1` attachment IDs and checks their verified canonical bindings and generation archive paths, alongside legacy filesystem attachments. Ordinary restore requires complete generation payloads and fences. Recovery from the recorded pre-operation safety snapshot instead preserves pre-existing missing files without recreating or rebinding incomplete generations; healthy generations are still verified and rebound. Present corrupt payloads or invalid identities remain errors in either mode.

## History incarnation replacement gate

The matched CLI requires the exact target image to qualify offline reset and
runtime `incarnation-v1` before a normal restore or data-restoring rollback can
replace live bytes. Earlier SQLite 0.0.30 images are unqualified. A new CLI does
not harden an old image, and the current browser activation blocker described in
[Sync internals](/documentation/cloud/sync-layer#history-replacement-and-saved-work)
also prevents release certification.

For a qualified target, all writers stop before the CLI journals a fresh reset
attempt/token, archive checksum, image digest and target/safety role outside the
data volume. The target-owned helper verifies the exact schema and rotates the
singleton in one SQLite transaction while clearing snapshot sessions/items and
device ACKs. It preserves canonical rows, log/counter/retention state and unresolved
evidence. H3 semantic certification must identify that same token before normal
startup. A startup boundary is journaled before writers can run. Re-extraction,
repeat restore and safety recovery always get fresh tokens; restart and ordinary
updates preserve identity.

Interrupted gates keep writers stopped. Review `status`, `doctor` and the durable
operation record before managed recovery. Explicit recovery may re-extract the
verified safety snapshot with a new attempt; an already-started target is never
automatically rolled back. An incapable emergency safety target preserves bytes
but stays stopped/isolated with `history-reset-required`. A capable safety target
still rotates when semantic certification is bypassed and remains durably degraded.
Status JSON exposes reset progress and certification; doctor rejects an uncertified
recorded history. Verified safety/archive evidence is pinned against ordinary
retention. Keep it until deliberate export/resolution and acceptance.

The host/CLI tests use a provider double and a native SQLite fixture. They do not
qualify a packed provider/image or Basic/SQLite/filesystem and Clerk/SQLite/S3
end-to-end restoration. Exact provider pins, historical migration qualification,
image builds and publication remain a separate activation unit.

The first-incarnation candidate uses health-only validation before opening user
admission. Automatic snapshot restoration requires matching immutable container,
image and validation-mode proof. After normal startup may occur, use explicit
`recover --restore --yes` or `rollback --yes`; both preserve current stopped data
before discarding every server change since the source snapshot.

Legacy snapshot policy `legacy-032-rollback-v1` is limited to the immediate
published 0.1.116 / SQLite 0.0.29 / complete-032 Basic Auth + filesystem snapshot
and exact allowlisted digest. It never resets/migrates the old database. Generic
incapable restores remain refused. Legacy service reports a compatibility
warning, has no installed incarnation and requires re-upgrade. Use the new exact
CLI with schema 2, preserve source and abandoned-history pins, and export
important old-tab work. Vault custody/external services are not rewound.

The new CLI's `verify` command supports that exact published 0.1.116 image,
including after rollback. It checks the running container against the allowlisted
image before using the legacy sync protocol, completes the same authentication,
file, database and log probes, and reports `incarnation protection unavailable`.
This result does not certify legacy history safety. Other image identities remain
subject to the current history-incarnation checks; a missing or malformed token
never enables legacy verification.

Activation is still blocked pending the exact hardened provider/image/browser
qualification. The pinned SQLite 0.0.39 profile binds generated capabilities to
its exact installed 039 migration set; registry availability alone is insufficient. A later qualified re-upgrade takes a fresh source
snapshot and initializes/verifies a fresh history with the complete 039 ledger under closed admission.

Candidate qualification uses the exact published SQLite 0.0.39 Basic profile
for incarnation and legacy rollback capabilities. Runtime capability metadata
is not a release receipt; native image and browser lifecycle checks remain
mandatory before promotion. SQLite 0.0.30 remains unqualified.

### Schema-2 dashboard compatibility

Published 0.1.127 and 0.1.128 dashboard lifecycle bundles can refuse operations
with “qualified to write schema 1” after state has reached schema 2. Use the
pinned 0.1.129 CLI for recovery and upgrade; preserve managed state and backups.
The corrected installed bundle retains its schema-2 writer qualification without
an npm manifest and still refuses unknown future schemas.


## Copyable error details in development and staging

On an error notice, open **Details**, then choose **Copy diagnostics**. The
expanded report is automatic in local development. On a staging SSR server set
\`NUXT_PUBLIC_ERROR_DIAGNOSTICS_ENABLED=true\`. For a staging Docker image, pass
\`--build-arg OR3_ERROR_DIAGNOSTICS_ENABLED=true\` so the setting is available in
the built offline shell as well. The default for production builds is off.

An expanded report can include the classified error, the last chat step
entered, a local request ID, the time, an allowlisted exception type, and
whether the browser reported being online and visible. The local request ID
identifies one browser attempt; it is not an upstream provider trace. The
report contains no message text, API keys, raw provider data, or stack trace.
Nothing is sent automatically. If clipboard access is unavailable, the same
report can be selected and copied by hand.

### Optional chat diagnostic inbox

On a signed-in SSR deployment with a configured site administrator, set
`NUXT_PUBLIC_ERROR_REPORTING_ENABLED=true` to offer **Preview report to site
admin** from chat error details. Reporting is off by default. The expanded
**Copy diagnostics** option is separate and works without sending anything.

Nothing is submitted on opening, previewing, or closing the report. The sender
must choose **Send to site admin** while online. The preview is the exact
diagnostic payload: a random receipt ID, this site's release version, the
classification and chat stage, and an optional app checkpoint and connection
status. When captured, a local request ID identifies the app's chat attempt; it
is not the report receipt ID or a verified provider/server trace. Reports
do not include user IDs, text, files, links, conversation IDs, keys, or provider
response bodies. The server authenticates and rate limits submissions by
account; it does not store the account identity in the report.

The site's super administrator can review the inbox under **Site → Chat
reports**. Workspace administrators cannot access it. The inbox shows
client-reported observations, not confirmed server events. It keeps up to 200
reports from the past 30 days in the instance's admin data directory. Expired
entries are pruned on the next successful inbox read or report submission;
backup copies follow the deployment's backup retention.
