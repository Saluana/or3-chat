# S3 Provider (`or3-provider-s3`)

S3-compatible storage provider for OR3 Cloud.

By default the provider uses mutable keys and leaves physical cleanup disabled.
The [opt-in versioned storage mode](#opt-in-versioned-storage) pairs S3 with
local SQLite and an independent recovery journal.

This provider:

- registers a server-side `StorageGatewayAdapter` with ID `s3`
- generates short-lived presigned upload/download URLs
- binds uploads to a checksum and exact content length, including verified legacy MD5 originals
- keeps S3 credentials **server-only** (never shipped to the browser)

Managed installations use the fixed profile in [Set up Cloud](/documentation/cloud/setup). The install commands and manual settings below are for editable source deployments; install only the providers your source configuration selects.

## Install

```bash
bun add or3-provider-s3
```

Local sibling package (dev):

```bash
bun add or3-provider-s3@link:../or3-provider-s3
```

## Required config

```bash
SSR_AUTH_ENABLED=true
OR3_STORAGE_ENABLED=true
NUXT_PUBLIC_STORAGE_PROVIDER=s3

# server-only S3 config
OR3_STORAGE_S3_REGION=us-east-1
OR3_STORAGE_S3_BUCKET=my-or3-bucket
OR3_STORAGE_S3_ACCESS_KEY_ID=...
OR3_STORAGE_S3_SECRET_ACCESS_KEY=...
```

### S3-compatible hosts (R2 / MinIO / B2)

Set an endpoint and (often) path-style:

```bash
OR3_STORAGE_S3_ENDPOINT=https://<account>.r2.cloudflarestorage.com
OR3_STORAGE_S3_FORCE_PATH_STYLE=true
```

## Optional config

```bash
# Presigned URL TTL (seconds). Default 900, maximum 3600.
OR3_STORAGE_S3_URL_TTL_SECONDS=900

# Optional key prefix inside the bucket (no leading slash)
OR3_STORAGE_S3_KEY_PREFIX=or3-storage

# Optional temporary credentials
OR3_STORAGE_S3_SESSION_TOKEN=...

# Checksum enforcement is mandatory. Omit this variable or set it to true.
OR3_STORAGE_S3_REQUIRE_CHECKSUM=true

# Development-only HTTP endpoint override
OR3_STORAGE_S3_ALLOW_INSECURE_HTTP=true
```

Endpoint URLs must use HTTP(S) and may not include embedded credentials, query
parameters, or fragments. HTTP still requires the explicit development override.
Bare and uppercase SHA-256 spellings are accepted and normalized to the same
lowercase `sha256:<hex>` identity for uploads, commits, and downloads.

## Bucket CORS (required)

Because uploads/downloads are **direct from browser → S3 host**, your bucket must allow CORS from your OR3 origin.

Minimum guidance:

- Methods: `GET`, `PUT`, `HEAD`
- Allowed headers: `Content-Type`, `Content-MD5`, `x-amz-*` and `If-None-Match` (versioned uploads and restores of older backups)
- Expose headers: `ETag`, `Content-Length`
- Allowed origins: your OR3 site origin(s)

(Exact JSON varies by host. R2/MinIO/AWS all support equivalent CORS rules.)

For a Hippius test bucket, use endpoint `https://s3.hippius.com`, region
`decentralized`, and path-style addressing. A localhost-only bucket CORS policy
with the methods and headers above was accepted and returned a successful
preflight in a live test. Hippius's published compatibility matrix describes
bucket CORS differently, so verify the policy and preflight for your actual
origin rather than assuming it is active.

`OR3_STORAGE_S3_REQUIRE_CHECKSUM=false` is rejected at startup. S3 uploads
require a signed checksum and `Content-Length`. New SHA-256 uploads use
`x-amz-checksum-sha256`; legacy MD5 uploads use `Content-MD5`.

### Direct transfers on Hippius

For Hippius, use the S3 endpoint with region `decentralized` and path-style
addressing. Preserve existing bucket CORS rules and allow the exact OR3 HTTPS
origin. For the November 26, 2026 staging check, the rule allowed GET, PUT and
HEAD; Content-Type, Content-MD5, x-amz-checksum-sha256 and Range; and exposed
ETag, Content-Length and Content-Range. Verify the rule readback and a signed
browser preflight for the actual deployment. A successful policy write is not
proof the gateway uses the policy.

Private staging verified direct browser upload and download with exact original
bytes, including a 104 MiB ZIP through the Files screen. A later run committed
a 130 MB ZIP in the UI and verified the original via the authenticated download
endpoint. Neither test qualifies a production bucket or physical iOS.
Workspace metadata can sync even if the original upload fails.

#### Production release gate for direct transfers

Use a private production bucket isolated from test data and server-only credentials scoped
as narrowly as the provider supports. Keep public access blocked and allow
only the actual production HTTPS origin and required methods and headers.
Do not include a staging origin or wildcard. CORS is a browser control, not
authorization; OR3 must check workspace permissions on every signing request.

Before allowing real user files, repeat these checks on the exact production
build and bucket with disposable fixtures:

- The authorized workspace can upload and download matching bytes, including
  a file over 100 MB. An unlisted browser origin fails the signed preflight.
- A signed-out caller and a distinct, signed-in non-member do not receive a
  signed download or upload grant. Verify that the owner's grant still works
  with the same fixture; an outage is not evidence of isolation.
- The direct object URL without a signature is denied. The same signed link
  works before expiry and is denied after expiry, without relying on browser
  CORS for the denial. Review the server-enforced maximum link lifetime.
- The app and edge do not cache signing responses. Check that request and
  error logs, telemetry and shared traces never contain live signed URLs.
  Treat a signed URL as a credential that can be replayed until it expires.
- If a required check fails, keep production cloud file transfers disabled
  until corrected. Re-run the gate after changes to the provider, origin,
  credential scope, signing code, or shared cache policy.

## How the default adapter works

The pinned `or3-provider-s3@0.0.24` client allows up to three attempts per
server-side operation. Each attempt has 2 seconds to connect and normally
5 seconds to receive response headers. Object reads allow 15 seconds for
headers and between chunks. Commit-marker reads and writes have a 20-second
limit across all attempts, and other operations have 30 seconds unless a
template upload allows longer. Responses held in memory are capped at 8 MiB and
error bodies at 1 MiB; streamed downloads are not capped. If a marker write succeeds but its response is
lost, the server checks the stored marker on retry without uploading the file
again. These limits leave direct browser transfer timeouts unchanged.

For the default adapter, Managed Cloud recognizes S3 provider versions 0.0.15
through 0.0.24 in backup manifests. Each backup must still pass inspection.
The [SQLite inspection profile](/documentation/cloud/provider-sqlite) specifies
the exact provider versions required in the current image.

Chat attachment reads accept uppercase or lowercase SHA-256 digests with or without the prefix. The storage ID must match the workspace object key.

OR3 client flow:

1. Client asks OR3 for a presigned URL: `POST /api/storage/presign-upload`
2. OR3 server checks `can('workspace.write')`, rate limits, size/MIME allowlist.
3. `or3-provider-s3` signs a presigned `PUT` URL.
4. Client uploads bytes directly to S3.
5. Client calls `POST /api/storage/commit` so the server can verify the upload (size/type) and finalize metadata.

Downloads are similar via `POST /api/storage/presign-download` + direct `GET`.
The gateway first requires a live, committed `file_meta` row in the requested
workspace and then verifies both the S3 object and its commit marker before
signing; a raw key/hash or pending upload cannot be downloaded.
The gateway supplies a canonical response MIME and disposition: generic files
are signed as `application/octet-stream` attachments, while supported raster
images and PDFs may be served inline. Direct S3 responses cannot add
`X-Content-Type-Options`, so the attachment/octet-stream policy is applied in
the signed request itself.
`POST /api/storage/delete` derives the object key from the authorized workspace
and hash, rejects a mismatched `storage_id`, and fails with 503 while the object or marker exists because deletion requires provider-owned coordination. An already absent pair succeeds.

When the sync backend supports upload intents, reservation and consumption must
be supplied together. Verified consumption happens before publishing the commit
marker. An exact retry within the original reservation lifetime or a verified
re-upload with a fresh reservation can reuse a matching marker. Expired receipts
and mismatched workspace, hash, storage ID, size, or MIME fail with 409. A quota
requires the paired reservation contract. Source and provider
artifacts must be upgraded together for exact consumed-receipt replay.

## File compatibility and usage

Basic Auth + SQLite + S3 is a supported source deployment combination. The host
workspace upload policy applies up to **1 GiB**, matching filesystem storage.
New files use SHA-256. Legacy MD5 identities are preserved during backup restore,
including references in messages and documents and separate MD5/SHA-256 identities
for identical bytes. Legacy commits stream and hash stored bytes before accepting
the upload; ETags and client metadata are not treated as checksum proof. Legacy
verification therefore needs an additional bounded server read.

The **Storage usage** admin action reports active metadata, retained Trash bytes,
active reservations, and current object bytes under the selected workspace prefix.
It requires `ListBucket` for object totals and scans at most 10,000 objects (or a
smaller requested `limit`). Partial, unavailable, or ambiguous observations stay
explicit. Old object versions, incomplete multipart uploads, physical disk capacity,
and the storage host's billed usage are not included. No observation deletes
objects or releases quota.

## Default adapter cleanup limits

Like filesystem storage, S3 cannot atomically coordinate physical object deletion
with metadata restores and reference writes in a separate sync database. Canonical
reference queries alone do not prevent this race. Destructive deletion and GC stay
disabled until the provider owns a deletion barrier honored by those writes.

GC validates its request and returns without listing or deleting objects:

```json
{ "deleted_count": 0, "status": "disabled", "reason": "deletion_coordination_required" }
```

The admin storage card exposes non-secret configuration diagnostics and a
**Check Storage GC Status** and **Storage usage** actions. It reports the same disabled reason, including
when canonical reference queries are available. Files and Trash use the selected
sync provider's canonical metadata; selecting S3 changes where bytes live.

## Compatibility verification

The provider requires SHA-256 upload enforcement, checksum retrieval via HEAD
(`ChecksumMode: ENABLED`), and conditional commit-marker writes
(`If-None-Match: *`). AWS requires checksum mode for checksum retrieval; encrypted
buckets can also need KMS permissions ([AWS HeadObject](https://docs.aws.amazon.com/AmazonS3/latest/API/API_HeadObject.html)).

The provider CI runs real upload/commit/download tests against disposable MinIO
and saves a JSON report. To qualify another S3 host, run the provider's opt-in
integration suite against a disposable bucket as described in its README. Endpoint
configuration alone is not proof that a host implements every required operation.

The host also provides two opt-in browser profiles with a disposable S3 bucket:

```bash
# Export the OR3_STORAGE_S3_* values for your disposable bucket first.
bun run test:e2e:file-backup:s3
bun run test:e2e:workspace-cloud --s3
```

These use real Basic Auth, SQLite, and the installed S3 artifact. The backup
profile covers CORS, interrupted direct uploads, cache retention, mixed legacy
backup/restore, reference preservation, Trash, and restart. Each run owns a random
object prefix and temporarily adds its exact local origin to bucket CORS; it
removes its objects and its own rule afterward. Test credentials therefore need
object read/write/delete/list and bucket CORS configuration permissions. Keep
production credentials out of these disposable tests. Reports and browser receipts
are saved under `test-results/file-backup-cloud-s3/` and the workspace harness's
`output/workspace-assistant-files/review-fixes/cloud-sqlite-s3-installed/`.

These capabilities ship in `or3-provider-s3@0.0.15` and later. The original qualification used `or3-provider-sqlite@0.0.28`. No local provider patch is required.

## Related

- [cloud/storage-layer](/documentation/cloud/storage-layer)
- [cloud/or3-cloud-wizard](/documentation/cloud/or3-cloud-wizard)
- [cloud/providers](/documentation/cloud/providers)

Legacy MD5 downloads never perform a server-side full-object read merely because
a caller asks for a verification receipt. They return a signed download link
without that receipt; commit still verifies legacy bytes. New browser uploads
use SHA-256. The default adapter accepts MD5 for legacy restores (including an empty target
workspace); it is not collision resistant and should not be used for new content.
Those uploads can create a file but never replace one, so the bucket CORS rule must
allow `If-None-Match` or restoring a backup with legacy files fails.

Browser transfer deadlines scale with file size, up to 50 minutes within the
one-hour signed-link lifetime. Direct uploads retry transient presign admission
failures before sending bytes. Uploads do not support resumable multipart transfer.

## Opt-in versioned storage

Use a server build with authenticated SQLite sync and S3 storage, the matching
installed providers and a persistent local database. Keep one authoritative
writer. Stop older servers and drain pending legacy uploads before enrollment.
All writers must use the same mode before accepting the first generation.
Update clients before allowing uploads. Existing legacy metadata can retain
only its previously live binding.
This mode requires explicit server configuration and a qualified private
bucket. It does not enable bucket versioning or migrate existing objects.
Use an editable source deployment. The managed Cloud backup and restore
commands reject this profile because their legacy object inventory cannot
prove generation and deletion history. Workspace exports are a separate flow.

### Prepare the storage pair

1. Enable bucket versioning and verify conditional writes, checksum handling,
   version-specific reads and deletion using a disposable bucket first. Permit
   the server to check bucket versioning. Allow `If-None-Match`, `Content-Type`,
   `x-amz-checksum-sha256` and `x-amz-meta-or3-*` headers from your exact browser
   origin. Test a signed preflight. Exclude the generation namespace from
   lifecycle deletion, version expiry and external writers.
2. Use the [local SQLite profile](/documentation/cloud/provider-sqlite) with
   WAL, synchronous FULL or EXTRA and foreign keys enabled. Stop the server,
   back up the database and use a fully checkpointed, current-schema database
   without sidecars. Never discard WAL files to pass this check.
3. Generate one private lowercase UUID v4 and keep it stable. Provision a
   separate owner-only directory (mode `0700`) for the recovery journal on an
   independent durable volume outside the sync database backup tree.
4. From the Chat source root with Node 24, initialize once while offline.
   Replace the example paths and values, using the exact endpoint, bucket and
   key prefix configured for the server. Omit `--prefix` when unset. Add
   `--new` only if the database does not exist yet. The initializer rejects
   prior S3 generation history.

```sh
node --import tsx scripts/storage/init-generation-journal.ts \
  --database /srv/sync/or3.sqlite --journal /srv/recovery/journal.sqlite \
  --namespace "$NAMESPACE_UUID" --endpoint https://s3.hippius.com \
  --bucket "$BUCKET" --prefix or3-storage
```

Add these server settings to the matching SQLite and S3 configuration, then
start the server. Keep deletion off during initial verification.

```sh
OR3_SQLITE_DB_PATH=/srv/sync/or3.sqlite
OR3_SQLITE_PRAGMA_JOURNAL_MODE=WAL
OR3_SQLITE_PRAGMA_SYNCHRONOUS=FULL
OR3_STORAGE_S3_GENERATION_NAMESPACE_ID=<same-lowercase-uuid-v4>
OR3_STORAGE_S3_GENERATION_JOURNAL_PATH=/srv/recovery/journal.sqlite
OR3_STORAGE_S3_GENERATION_CLEANUP_ENABLED=false
```

### Upload, resume and restore

New uploads require SHA-256. The server reserves retained quota before issuing
a conditional PUT bound to the workspace, generation, MIME type, checksum and
size. Signed grants last at most 900 seconds. Commit verifies the immutable
payload by reading and hashing its bytes. Downloads use the published version.
A retry by the same owner can reuse the same unexpired reservation without
extending it. A completed transfer awaiting metadata can resume after
verification without another PUT. Credential expiry alone never releases quota.

An exact live match can reuse verified bytes. Restoring a removed file requires
its original generation ID in the storage path and a verified restore reservation.
Neither path issues another upload grant. A claimed generation cannot be
restored. Replacement waits for confirmed deletion and gets a new identity.
Older canonical files remain readable, including legacy hashes. Versioned mode
refuses mutable writes and implicit adoption of those legacy objects. Ordinary
retention leaves them in place. [Account deletion](/documentation/cloud/admin-customer-operations#account-deletion)
handles legacy versions after verifying exclusive ownership in the existing bucket.
Use the offline backup preparation below for legacy MD5 imports.

### Cleanup and disaster recovery

Both manual and scheduled S3 cleanup require
`OR3_STORAGE_S3_GENERATION_CLEANUP_ENABLED=true` and the exact workspace ID
in `OR3_STORAGE_RETENTION_WORKSPACES`, a comma-separated list of up to 100
IDs. Enable these only after qualification and restart after changes.
Allowlisting enables scheduled cleanup and interrupted upload recovery.
Manual cleanup acts on selected generations only. The worker rotates through
one workspace per hour and checks up to 25 records per scan. See
[admin operations](/documentation/cloud/admin-customer-operations#versioned-s3-cleanup-and-interrupted-uploads)
for retention and retry rules. The 30-day minimum depends on canonical
eligibility. It does not promise removal 30 days after cancellation or purge
backups.

Removal requires a durable claim, leaves a permanent tombstone and receipts,
and removes only the exact payload version. Quota stays charged until confirmed
removal is acknowledged. Never suspend versioning or delete those small records.

Before restoring a sync database, keep it isolated and rerun the initialization
command against the checkpoint with `--verify` and the **current original
journal**. Never rewind, replace or recreate the journal alongside a database
restore. On mismatch, keep the server stopped and locate the latest trusted
matching checkpoint. This check protects deletion history. It does not recover
lost payloads. Retain the original namespace and settings after enrollment,
including when disabling cleanup.

Live qualification uses **new disposable buckets**, never the configured data
bucket. Run `bun run test:e2e:s3-generations:protocol --env <private-env-file>`
for the endpoint protocol probe. The provider's named `test:e2e:generations` lane
uses `OR3_GENERATION_TEST_ENV` and `OR3_PROJECT_HOST_ROOT` for real S3 + SQLite
qualification, including HTTP authorization, restore, stale uploads, interrupted
cleanup and retained quota. `OR3_S3_ARTIFACT_ROOT` and `OR3_SQLITE_ARTIFACT_ROOT`
can point at package roots to qualify built artifacts.

For the Chat host restart and recovery test, use a private test environment
file containing the HTTPS endpoint, region and test access keys. Use an
isolated account with permission to create, version, inspect and remove a
fresh bucket and its object versions. This test makes **billable network
requests** and performs destructive cleanup of its fixtures. Keep production
credentials out of the test environment.

```sh
OR3_GENERATION_TEST_ENV=/absolute/private/file bun run test:live scripts/test/versioned-recovery.live.test.ts --maxWorkers=1
```

Confirm the test ran and the JSON receipt under `output/versioned-recovery/`
shows both `verified` and `removed` as true. Inspect any incomplete fixture
before retrying. A skipped run provides no qualification.

For browser qualification, use Node 24 and an installed Playwright Chromium.
Run `bun --no-env-file run test:e2e:s3-generations:browser --dry-run` to check
test discovery and disposable journal initialization without network access.
Use the same private file (absolute path, regular file, mode `600`) for the
billable run. The account also needs bucket CORS permissions.

```sh
OR3_GENERATION_TEST_ENV=/absolute/private/file bun --no-env-file run test:e2e:s3-generations:browser --live
```

The runner ignores configured buckets and prefixes. It creates a new versioned
bucket, allows one loopback browser origin, and tests Trash recovery, backup to a
new workspace, stale downloads and offline uploads across a closed tab. It
removes only exact versions in the test namespace and verifies the bucket is
gone. Check the private receipt in `output/versioned-browser/` for `passed: 2`,
`materializedWorkspaces: 3`, `verified: true` and `removed: true`. Investigate any
incomplete cleanup before rerunning.

**Production activation remains a separate operation.** Before selecting this
mode, qualify the complete browser transfer/Trash-restore flow, fresh-workspace
backup recovery, retention policy, CORS, and the installed provider pair. There is
no automatic rollout or conversion of legacy data.

## Account credential inventory

Deployments without a server vault can skip this step. For OR3 Secrets, the runtime API can list only an exact scope. Seed a separate, durable SQLite inventory before enabling account deletion so the worker can find credentials for disabled plugins and workspaces a user has left. Use one inventory per vault and namespace, shared by every Chat writer on the same host.

1. Stop Chat, all other credential writers and the vault service. Work from the vault custody environment with the current database. Verify the audit chain against an independently retained receipt. Only for a trusted first initialization without an earlier receipt, omit `--receipt-file`. Use new private output paths.
2. From the Chat source root with Node 24 and dependencies installed, run the following with the configured namespace and vault ID. Use absolute paths, a private operator-owned directory (0700) for the catalog, and regular single-link files (0600) for the receipt and database.

```sh
umask 077
mkdir -m 700 /srv/maintenance/new-catalog
or3-secrets audit verify --vault-dir /srv/vault --key-file /srv/keys/master.key \
  --receipt-file /srv/independent/previous-receipt.json > /srv/maintenance/head.json
node --import tsx scripts/storage/init-account-vault.ts \
  --database /srv/vault/vault.sqlite --receipt /srv/maintenance/head.json \
  --catalog /srv/maintenance/new-catalog/catalog.sqlite \
  --namespace or3 --vault-id "$VAULT_ID"
```

3. Continue only after both commands succeed. The importer matches the verified vault ID, audit sequence and MAC to the database and inventories scope metadata without reading secret values. Retain the new receipt independently. Install only the completed catalog in a separate durable, private Chat-owned directory (0700, file 0600). Keep the vault database, master key and verification receipts outside Chat.
4. Set `OR3_ACCOUNT_DELETION_VAULT_CATALOG_PATH=/srv/recovery/private/catalog.sqlite` on every Chat worker before resuming writes. Keep this setting even when pausing new deletion requests. Ensure the service token allows metadata listing and deletion for all relevant scopes. Prevent untracked external writes. Restart the vault and Chat. Missing or mismatched inventory blocks deletion intake.

Chat records a pending write before sending a credential and clears it after acknowledgement. An interrupted write can block the affected account's cleanup. Stop all writers and the vault again. Securely copy the **current** catalog into a fresh private maintenance directory, repeat audit verification to a fresh receipt, then run the importer against that copy with `--rescan`. The importer verifies continuity from the previous audit head before reconciling pending writes. Install the verified replacement while stopped and resume the worker. Never manually remove pending rows or restore the catalog independently. If the audit chain changed during a restore, reconcile deletion records and prevent credential resurrection before qualifying a new inventory.

The worker deletes by revision and checks remaining metadata. Removing a saved credential does not revoke the token at its upstream provider. To exercise the flow against a disposable local vault with the OR3 Secrets CLI installed, run `bun run test:live scripts/test/account-credentials.live.test.ts --maxWorkers=1`.

## Prepare legacy SHA-256 backups offline

`bun run storage:prepare-sha256-backup --input original.or3cloud --output prepared.or3cloud`
verifies the complete source and originals, prepares a separate SHA-256 archive,
and verifies the output. It never overwrites a file, connects to storage, changes
a workspace, or enables deletion. Keep the original backup.

The initial converter supports file metadata, chat attachment lists and document
image references. It refuses duplicate identities with the same bytes, opaque KV
settings/extension values, encoded document revisions and unrecognized legacy
references. It does not guess how plugins store references or silently merge
metadata. Such backups need a specific converter and qualification before
migration. Normal backup restore retains its existing behavior.

A separately approved cutover restores the prepared archive into a **new**
workspace and verifies its conversations, documents and files before retiring any
old workspace. Production migration and deletion remain off.
