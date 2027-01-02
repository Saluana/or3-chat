# Customer support and operations

The super-admin dashboard includes support pages for explaining an account's
access, diagnosing refused uploads, and making narrow, recorded corrections.
They use the separately authenticated super-admin login (not workspace-admin or
deployment-admin grants). Reading a page never creates a billing account, trial,
user, workspace or membership, and never calls Stripe or scans storage. Pages do
not show conversations, documents, file names, API keys or card details.

Sign in with your deployment admin credentials. After updating from an earlier
preview, sign in again. HTTPS deployments use a secure, host-only
`__Host-or3_admin` session cookie. Tools that sign in through
`POST /api/admin/auth/login` must send JSON, the exact origin of the dashboard,
and `X-OR3-Admin-Intent: admin`.

## Account deletion

Export each workspace you want to keep before starting. In **Settings → Account**,
select **Delete account**. Review the personal workspaces to erase and the
memberships to leave. Select **Continue** and type `DELETE MY ACCOUNT`, then select
**Permanently delete account**. Basic Auth requires the current password.
Clerk requires recent verification of the sign-in factors. Each review is
bound to the signed-in account and expires after five minutes. If ownership
or membership changed, review again.

Acceptance is irreversible. OR3 blocks access immediately and displays a
downloadable receipt. Save it for support. It confirms the request was
accepted. Cloud cleanup continues in the background. Canceling a subscription,
emptying Trash or signing out alone never starts account deletion.

- Personal workspaces include Trash and previously deleted workspaces.
  Shared data stays with the workspace. A departing primary owner leaves
  ownership with an existing co-owner. If other members remain and there is
  no co-owner, arrange an ownership transfer first. A viewer or editor is
  never promoted automatically. Finish any pending Connect provisioning first.
- OR3 removes personal sign-in, sync and credential records and revokes
  connections. Hosted billing expires matching open Checkout sessions and
  stops renewals on verified OR3 subscriptions at the period end. It does
  not issue a refund or close unrelated Stripe products. Investigate a
  stalled billing step promptly, especially near renewal.
- In the **existing bucket**, the worker handles both versioned uploads and
  older files. After a two-hour wait for old signed links to expire, it lists
  the exact personal workspace prefix. It targets canonical MD5 and SHA-256
  files, their metadata sidecars, overwritten versions, pre-versioning
  `null` versions, delete markers and incomplete multipart uploads.
  It rechecks an empty prefix at least 15 minutes later and performs a final
  pass. Unexpected keys or incomplete results keep cleanup pending.
- Global template media needs an exclusive publication record and matching
  bytes. Historical media with no surviving ownership record needs separate
  investigation. Never infer ownership from a shared hash or delete an entire
  bucket. Financial records, deletion receipts, identifiers needed to block
  replay, independent backups, exports and other devices can retain data.

### Enable account deletion

1. Qualify the [versioned SQLite and S3 configuration](/documentation/cloud/provider-s3#opt-in-versioned-storage).
   Keep the current endpoint, bucket and key prefix. Stop older writers,
   exclude external writes and lifecycle expiry, enable bucket versioning and
   retain the independent recovery journal. Preserve
   `OR3_STORAGE_S3_GENERATION_NAMESPACE_ID` and
   `OR3_STORAGE_S3_GENERATION_JOURNAL_PATH` across restarts and restores.
   Grant the service permissions to inspect versioning, list keys, versions
   and multipart uploads, read and delete exact versions and abort uploads.
   Account deletion is independent of ordinary retention. You can leave
   `OR3_STORAGE_S3_GENERATION_CLEANUP_ENABLED=false`.
2. For Clerk, verify the instance is dedicated to this deployment before
   setting `OR3_ACCOUNT_DELETION_DEDICATED_CLERK=true`. The configured
   `NUXT_CLERK_SECRET_KEY` must allow session and user verification and user
   deletion. Never enable this for a Clerk instance shared with another app.
   For Basic Auth, use its persistent local database and retire the bootstrap
   password before deleting the bootstrap account.
3. If OR3 Secrets is configured, prepare the
   [account credential inventory](/documentation/cloud/provider-s3#account-credential-inventory)
   and set `OR3_ACCOUNT_DELETION_VAULT_CATALOG_PATH` before accepting requests.
   Verify the configured billing, identity, vault and Connect services using
   test accounts first.
4. Set `OR3_ACCOUNT_DELETION_ENABLED=true` on the server and restart.
   It defaults to off. Set it to `false` and restart to pause new requests.
   Keep the original services, namespace, journal and inventory in place.
   Pending jobs continue and closed accounts stay blocked.

The optional live test below incurs storage requests. It creates a temporary
test bucket, verifies mixed legacy and current files, checks isolation, then
verifies removal of the test bucket. Review the receipt in
`output/account-legacy/`. It never uses the configured data bucket.

```sh
OR3_GENERATION_TEST_ENV=/absolute/path/to/private-test.env \
  bun --no-env-file run test:live scripts/test/account-legacy.live.test.ts --maxWorkers=1
```

### Check a deletion receipt

Verify the requester independently before discussing a receipt. Use a
read-only connection to the canonical sync database and bind the receipt UUID
as the parameter in this query.

```sql
SELECT request_id, accepted_at, completed_at, identity_done, billing_done,
       connect_done, secrets_done, retry_at, attempts, last_error
FROM account_deletions WHERE request_id = ?;
```

Times are Unix milliseconds. A null `completed_at` means work remains.
`last_error` identifies the failed stage. The worker retries after restart
and backs off to at most one hour between failures. Check provider outages,
permissions, account bindings and pending writes. Changes to keys or storage
bindings during cleanup can require operator review. Keep the account blocked
and resolve the cause. Never clear the receipt or mark it complete by hand.
If a checkpoint fails verification, isolate it and verify a current checkpoint
against the original independent journal before resuming service.

## Customers

**Admin → Customers** (`/admin/customers`) searches canonical users by email,
display name or account ID (at most 200 characters, 50 rows per page). On a
hosted-billing deployment the Paid, Trial and Needs attention filters run on the
server over every billing record, not just the visible page. Counts cover
accounts with a Cloud billing record; users who never started Cloud appear only
under All. Last server contact is the latest sync cursor write. It is not proof
of a completed sync and says nothing about offline device contents.

The account page (`/admin/customers/:id`) shows identity, owned workspaces
(including deleted ones, which are retained and still charged), memberships,
and, with hosted billing installed:

- **Cloud access** with every blocking reason: payment review hold, support
  pause, no active plan/trial/grant, or "Cloud not started" when there is no
  billing record.
- **Payment facts** from Stripe reconciliation, separate from access.
- **Trial decision** (granted, denied, none) and the original deadline.
- **Storage accounting** from one database snapshot: retained files, reserved
  uploads (in progress and from expired links), deleted-workspace bytes, the
  allowance and workspace cap. The upload diagnosis names the controlling
  restriction for a hypothetical file using the same arithmetic as admission;
  it never authorizes an upload.
- **Support history**: every refresh, decision and exception with actor and reason.

## Support actions

Decisions and exceptions need a reason (1–500 characters). Refresh records its actor without requiring a reason. Commands carry an operation ID and are
checked against the account revision you were looking at. A conflicting change
returns 409 and keeps your form input. If a request times out, submitting again
reuses the same operation ID, so it cannot apply twice.

| Action | Effect |
|---|---|
| Refresh from Stripe | Targeted reconciliation under the account lease. Failure keeps the last confirmed facts and any hold. Never clears a review. |
| Resolve review | Refreshes first; removes only the reviewed holds. Paid dates are not changed. |
| Grant temporary access | Choose a storage allowance and a future end time within 366 days. The form starts one week ahead, so check the day and month when changing the year. Complimentary access leaves payments unchanged, excludes the `paid` capability and respects holds and pauses. |
| Extend trial | Trial access until a new time (at most 90 days). The original trial decision and deadline are kept. Refused while a subscription exists. |
| Additional storage | Bytes added to the current plan, trial or grant allowance, with optional expiry. On its own it does not grant access. |
| Pause hosted access | Stops sync, uploads and new background jobs for this account. Sign-in, Free Local, foreground chat with the customer's own key, downloads, export and billing stay available. |
| Suspend Mac remote access | Blocks the generated and custom addresses and ends shared connections. Direct connections end within five minutes. The custom name stays reserved. Billing, local files and other Cloud services are unchanged. |
| Restore Mac remote access | Allows the owner to reconnect the Mac and pair devices again. The same applies when a timed suspension expires. |
| Pause uploads / background jobs | Refuses only that kind of new work for workspaces this account owns. |

Exceptions are stored in the private billing database (`billing_support`) with
audit records in `billing_admin_actions`. Expiry is evaluated on each request.

## Storage

**Admin → Storage** (`/admin/storage`) shows deployment-wide charged bytes,
reservations and deleted-workspace bytes, the allowances and workspace cap, and
the largest accounts. Physical bytes are never measured on page load; use the
provider usage action under Operations. Deleted files, emptied Trash and expired
upload links do not release charged bytes until safe reclamation is supported.

Changing the current offer cohort’s trial or paid allowance in **Hosted billing** offers an
impact preview: affected paid and trial accounts, newly over-limit counts and
examples, with the measurement time. The form requires a matching preview and reason; the allowance change and its audit record commit in one transaction. Lowering a limit never deletes files or
blocks downloads; over-limit accounts only stop admitting new uploads.

## Service pauses

**Advanced settings → Service pauses** stops one kind of new work deployment-wide,
with an optional expiry:

- **New uploads**: presign requests return 503 with `Retry-After` and
  `data.code = "service_paused"`. Downloads, already admitted uploads and
  issued upload links (until they expire) continue.
- **New background jobs**: background admissions are refused; running jobs and
  foreground chat continue.
- **New registrations**: new accounts are refused; existing users sign in. The
  registration mode applies again after resuming. The bootstrap owner's first
  sign-in is not affected.
- **New purchases** (hosted billing): Checkout sessions are not created or
  returned. A session already opened can still complete at Stripe; its webhooks
  are processed normally. The billing portal stays available.

The policy is stored as `service-pauses.json` in the private admin data directory
(`OR3_ADMIN_DATA_DIR`). If it cannot be read, those four kinds of new work are
refused (503, `pause_policy_unavailable`) rather than silently resumed.

## Billing health

**Hosted billing** has four tabs. *Overview & allowances* shows the Stripe mode
(test or live), the current offer, the last explicit price check (run with **Check
price in Stripe**; opening the page never contacts Stripe), the latest per-account
reconciliation, paid/trial/hold counts and failed processing, plus the allowance
form. *Review queue* lists open reviews (oldest 50) with links to the account.
*Processing* lists webhook and admin-refresh outcomes for 30 days
(`billing_processing_outcomes`): succeeded, failed (classified code, attempts),
unmatched (unknown customer) or skipped. A failed handler writes no dedup marker,
so Stripe can retry; a correctly processed `invoice.payment_failed` is a customer
payment failure, not a processing failure. No payloads are stored.

## Configuration sources

In **Advanced settings** each entry shows how it applies (immediately, restart,
new build, data migration, view only) and where its value comes from: a saved
site setting, the environment, the built-in default (an unset variable is not an
override), or **Enforced by hosted billing** (personal AI keys required and guest
access off; these cannot be edited). Changing the sync, storage or auth provider
is labelled as a data migration, which a restart does not perform.

## Overview

The Overview's **Needs attention** list links to the view that resolves each
item: review holds, failed billing processing, accounts at 85% or more of their
allowance (among the 50 largest), active service pauses, an unreadable pause
policy, and incomplete administrative operations. It reads local records only.
Backup verification is not reported by the application; checks it cannot run
are listed as not checked.

## Activity

**Admin → Activity** (`/admin/activity`) merges the private administration
journal (`activity-journal.jsonl` in the admin data directory) with billing
decisions, filtered by target, actor, action and time. Journal operations record
intent before acting and outcome after; an operation interrupted in between is
shown as **incomplete**. An operation ID can begin only once in the journal; the
server indexes the file once per process and then reads only newly appended
records. Billing decisions are written atomically with their
state change. Each source states when its records begin. Secret-like and
oversized values are never written to either history.

## HTTP endpoints

All require the super-admin cookie, return `Cache-Control: no-store`, and take
explicit target IDs. Commands also require the admin origin and
`x-or3-admin-intent: admin` header, validated bounded JSON, and rate limits.

| Endpoint | Purpose |
|---|---|
| `GET /api/admin/customers`, `GET /api/admin/customers/:id` | Canonical directory and identity/workspace inspection |
| `GET /api/admin/hosted-billing/accounts?ids=…\|filter=…\|counts=1` | Billing summaries, server-side filters, counts |
| `GET /api/admin/hosted-billing/accounts/:id` | Payment, access, review and support projection |
| `GET /api/admin/hosted-billing/accounts/:id/storage` | Storage breakdown and upload explanation |
| `POST /api/admin/hosted-billing/accounts/:id/(refresh\|review\|support)` | Audited commands |
| `GET /api/admin/hosted-billing/storage`, `GET /api/admin/hosted-billing/quota-impact` | Deployment accounting, allowance impact preview |
| `GET/POST /api/admin/system/pauses` | Deployment pauses |
| `GET/POST /api/admin/hosted-billing/offers` | Accepted history, explicit validation/preview and revisioned offer commands |
| `GET /api/admin/storage/candidates?workspaceId=…` | Explicit bounded advisory generation inspection; legacy excluded, no physical scan or claim |
| `POST /api/admin/storage/cleanup` | Super-admin, audited bounded cleanup of previewed generation IDs; available only for a qualified provider pairing |
| `POST /api/admin/system/checks`, `GET /api/admin/system/recovery` | Explicit provider checks and read-only recovery coverage |
| `GET /api/admin/activity`, `GET /api/admin/hosted-billing/activity` | History sources |

## Provider support

Customer inspection uses optional `WorkspaceAccessStore` reads
(`listCustomers`, `getCustomersByIds`, `getCustomerWorkspaces`). The SQLite
provider implements them; other providers show the directory as unavailable and
keep using **Workspaces**. Sync observation reads are optional and remain unavailable
until the selected provider supports them.

## Completed sync observations

The account page separately shows cursor contact, the last completed server
push/pull/snapshot/cursor request (including no-op success), and the latest
classified failure. This is server observation, not device synchronization state.
It cannot inspect offline edits. SQLite migration 032 stores only the latest
success/failure per user/workspace; the projection covers up to 500 workspaces.
A push with rejected items records a classified failure. Diagnostic writes run
off the request path. A changed outcome or failure code is written immediately;
repeats of the same outcome (including a burst of rate-limited requests) are
coalesced to one write per user/workspace per minute, so their timestamps can
lag by up to a minute and the newest repeat can be lost on restart. A diagnostic
write failure never turns a successful sync operation into a failure.

## Capacity and resource controls

**Storage → Upload limits** selects the existing workspace file policy
form. Maximum upload size is enforced at presign admission; device cache settings
control the client cache, not server storage. Deployment MIME and workspace quota
controls retain their existing supported configuration path.

The site settings `OR3_STORAGE_CAPACITY_WARNING_PERCENT` (85) and
`OR3_STORAGE_CAPACITY_CRITICAL_PERCENT` (95) must be integers from 1–100 with
warning below critical. They warn against an explicitly measured host volume;
they never change upload quotas. Other applications can consume that volume.
Missing capacity, including object-store capacity, is unknown. Usage scans remain
an explicit bounded action in System.

**Advanced settings → Resource & feature policy** groups resolved background job
concurrency/timeouts, personal-key funding policy, rate-limit groups, models,
features, plugins and registration. It links to existing owning forms. Background
limits apply to new admissions after the supported deployment restart; already
admitted work retains its completion path. Unsupported deployment writers remain
read-only. Requiring personal AI keys differs from merely allowing overrides.

## Health checks and recovery coverage

**Operations → Health checks** separates enabled configuration from an observed check. **Check now**
runs optional provider probes, each bounded to 1.5 seconds. SQLite probes a
canonical database read. Providers without a probe show **Not checked**. Checks older
than five minutes show **Check again**. This does not test every provider operation.
Background recovery reports observations from this process only and resets at
restart; absence of an observation is unknown.

The recovery panel reads the existing managed operator’s fixed `/v2/recovery`
endpoint. A reported rollback snapshot is not proof of a tested backup. Canonical
data, authentication, files, configuration, billing/trials/support, credential
escrow and an independent copy each remain unknown without a component receipt.
No last recovery-test date is invented. The panel shows a sanitized incomplete
operation and gives manual CLI guidance when the operator is unavailable. It
cannot run backup, restore, shell or Docker commands.

## Accepted historical offers

A fresh database starts with USD $50/year and $5/month when both prices are configured,
or the original USD $40/year for annual-only hosts. Both intervals share storage allowances. The environment price ID is a bootstrap value; changing
it later cannot silently replace accepted terms. A startup warning identifies a
mismatch with the saved current offer; manage subsequent changes in **Accepted offers**.
**Accepted offers** lists the
current, grandfathered and retired prices. Retired prices remain recognized for
reconciliation and paid invoice coverage. Unknown or multi-item/multiple live
subscriptions require review and retain confirmed paid dates.

A new offer uses an active licensed annual USD Stripe price, an optional monthly price on the same product, exact cents,
paid/trial GB and 1–90 trial days. Validate and preview before confirming with a
reason and current revision. The command validates Stripe again and records the
change atomically with its audit decision. It never changes a Stripe price or
migrates subscriptions. Checkout attempts retain their selected offer through
ambiguous retries. Existing trials keep their deadline and cohort allowance;
new trials use the current offer. The allowance form and impact preview affect
only the current cohort. Live activation requires the disposable Stripe gate.

## Reclamation gate

The workspace dry run inspects up to 25 enrolled versions per page. It shows
canonical SQLite blockers and estimates logical bytes. Actual space reclaimed
depends on the storage backend. Inspection leaves files, claims and accounting
unchanged. Mutable legacy files and expired-account purge remain excluded.

Manual cleanup selects the eligible or interrupted generation IDs from the
current page. The server checks the selection again, including references and
retention, before claiming anything. Inspect the page again after an
interruption to see outstanding claims. Activity history records completed,
blocked and pending counts. A retry uses the same durable claim.

Automatic cleanup is opt-in through
`OR3_STORAGE_RETENTION_WORKSPACES=workspace_id,another_workspace_id`. Use up to
100 explicit workspace IDs. An empty list disables the schedule. Each hourly
turn visits one workspace in rotation and examines up to 25 generations.
Shutdown waits for the active batch. Restart starts each scan at the beginning
and preserves claims. Filesystem retention is seven days and a pending batch
retries on the same page.

### Versioned S3 cleanup and interrupted uploads

Follow the [S3 provider guide](/documentation/cloud/provider-s3#opt-in-versioned-storage) to configure an enrolled
SQLite/S3 pair, its stable namespace and its independent recovery journal.
Both manual and scheduled S3 cleanup require
`OR3_STORAGE_S3_GENERATION_CLEANUP_ENABLED=true` and the exact workspace in
`OR3_STORAGE_RETENTION_WORKSPACES`. Restart after changing these settings.
Without approval the preview stays read-only. Adding a workspace to the list
also enables scheduled maintenance for that workspace.

A managed S3 version needs at least 30 days since its last relevant activity.
An expired upload or restore waits at least 30 days after expiry, readiness,
publication or later relevant activity, whichever came last. Live references
and unverified evidence prevent removal. Each scheduled S3 turn independently
checks up to 25 upload records, even when no generation exists yet. A failed
initial reservation can regain a durable readiness receipt without granting
another upload URL. Manual cleanup never scans unrelated uploads.

Both S3 scans move past pending objects and revisit them on subsequent passes.
The server checks the independent journal, verifies removal of the exact
payload version and retains the upload fence. Charged bytes stay in the
workspace ledger until removal is acknowledged and no other generation or
reservation needs the charge. No retention job scans the bucket.

The offer editor is available after disposable Stripe API and browser
qualification. It requires explicit price validation and impact preview, a reason,
and the current offer revision. Confirmation validates the price again; retiring
an offer preserves its recognition for existing subscribers. Opening the page
remains local and never contacts Stripe. This development qualification does not
change a live price or replace release/deployment verification.

### Opt-in enrolled-generation cleanup

On Linux, the SQLite/filesystem pairing exposes managed-generation cleanup only when `OR3_STORAGE_FS_CLEANUP_NAMESPACE_ID` names the existing filesystem namespace UUID and SQLite runs with `OR3_SQLITE_PRAGMA_SYNCHRONOUS=FULL` (or `EXTRA`). The namespace must already have been provisioned by the generation protocol; this setting neither provisions it nor enrolls legacy files. It does not change normal upload/download routing. Leave the namespace setting unset to keep cleanup unavailable. D1 and other unsupported drivers remain unavailable.

Manual admin cleanup rechecks canonical eligibility and uses the installed filesystem remover. Optional `OR3_STORAGE_RETENTION_WORKSPACES` selects explicit workspace IDs for the same audited primitive, with seven-day retention and at most 25 examined generations per hourly turn. Changing these environment settings requires a managed restart. Defaults remain disabled. Both settings are operator-managed and preserved when reapplying the setup wizard; setup does not enable cleanup. Use the repaired managed backup/restore path for enrolled data; raw file copying is not a supported restore.
