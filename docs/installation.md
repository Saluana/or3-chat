# OR3 Cloud installation and operations

If you are choosing a setup route, start with [Start here](start-here.md).

The supported self-hosted distribution is `@or3/cloud`. It runs the same
versioned OR3 container on a local machine or on a single VPS, so the VPS does
not need an OR3 source checkout, application `node_modules`, or a local Docker
build.

The supported production profile is Basic Auth + SQLite sync + filesystem
storage. Basic Auth protects OR3 itself; each user still needs an OpenRouter
account or API key to use AI models.

Managed Cloud is intentionally a fixed profile. Optional Clerk, Convex, S3,
custom provider selection, source rebuilds, and remote Connect configuration
are advanced/source paths rather than setup steps for a managed deployment.

## Prerequisites

Install Docker Engine and Docker Compose v2. Node.js 24.22.1+ on the 24.x line is needed only for
`npx` to download and invoke the operator CLI. Verify:

```bash
docker version
docker compose version
node --version
npx --version
```

The OR3 container owns application dependencies. Do not run `npm install` in
the deployment directory.

## Supported architectures

OR3 publishes container images for `linux/amd64` and `linux/arm64`. The CLI
checks the published image manifest against the host architecture before it
writes any deployment state, so an unsupported host fails with a plain-language
message instead of a half-initialized deployment. If your machine is not
supported, install on a supported machine or wait for a release that covers your
architecture.

## Run locally

This keeps OR3 private on the local machine and does not install Caddy:

```bash
npx @or3/cloud init --local
```

The command asks for the administrator email and creates an `or3-cloud`
folder. It writes separate app owner and `/admin` passwords to the mode-`0600`
`or3-cloud/.or3-initial-credentials` file. Save both in a password manager, then
remove the file. On an older install that still uses the same password for both
logins, follow the [credential reset guide](../public/_documentation/cloud/deployment-operations.md#credential-reset).
Open `http://127.0.0.1:3000`; use `--port 3100` if needed.

For automation, pass `--admin-password-file /path/to/password` (preferred) or
`--admin-password 'A-valid-password'`. This sets the `/admin` password. The CLI
generates the owner password separately. The file option keeps the supplied
password out of shell history.

Run these from inside the `or3-cloud` folder:

```bash
npx @or3/cloud doctor
npx @or3/cloud backup
npx @or3/cloud update
npx @or3/cloud rollback --yes
npx @or3/cloud recover
npx @or3/cloud status
npx @or3/cloud logs --tail 200
npx @or3/cloud start
npx @or3/cloud stop
npx @or3/cloud restart
```

Registration is invite-only. The bootstrap owner is the only account created
on first sign-in; anonymous visitors cannot register. After signing in, invite
additional people through the in-product workspace/admin invitation flow. The
owner password and `/admin` password are separate credentials after setup.

The immutable managed image keeps bundled plugins and themes, but hides custom
upload/install controls because it cannot rebuild and restart trusted source.
Use the source-development path for extensions you own and can rebuild.

## Public VPS with Caddy

Use a Linux VPS with at least two CPU cores, 4 GB RAM, and 20 GB disk. Create
an `A` record such as `cloud.example.com` pointing at the VPS before starting
public mode. Open TCP 22, 80, and 443 in the VPS provider firewall; UDP 443 is
optional for HTTP/3.

The installer never changes the host firewall. Use exactly one firewall
manager. If the host uses nftables, add equivalent rules to the existing input
chain before its final drop/reject rule:

```nft
ct state established,related accept
iif lo accept
tcp dport 22 accept
tcp dport { 80, 443 } accept
udp dport 443 accept
```

Validate and apply your existing ruleset from a provider-console session:

```bash
sudo nft -c -f /etc/nftables.conf
sudo nft -f /etc/nftables.conf
```

If the host uses UFW instead, allow `OpenSSH`, `80/tcp`, `443/tcp`, and
optionally `443/udp`. Do not enable UFW alongside a directly managed nftables
policy.

Start the public deployment:

```bash
npx @or3/cloud init --public \
  --domain cloud.example.com
```

Caddy owns ports 80 and 443 and proxies to OR3 over the private Compose
network. OR3 remains bound to `127.0.0.1:3000`; there is no public firewall
rule for port 3000.

Verify:

```bash
npx @or3/cloud doctor
curl --fail --show-error 'https://cloud.example.com/api/health?deep=true'
```

Open the domain, sign in, send a test message, and upload a small file.

The Caddy proxy redirects HTTP to HTTPS and adds HSTS (HTTPS only),
`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, and a minimal
`Permissions-Policy`. Local mode has no Caddy and remains usable over loopback
HTTP.

### Cloudflare

For the first deployment, use DNS-only (grey cloud) until Caddy has obtained a
certificate. If you enable the Cloudflare proxy afterward, set SSL/TLS mode to
**Full (strict)**. Do not use Flexible mode; it can create HTTPS redirect
loops. Keep origin TCP 80 available for Caddy redirects and ACME challenges.

If you later restrict the origin firewall, allow Cloudflare's current published
IP ranges rather than copying an old list into this guide.

### Tailscale

Local mode is already loopback-only. To expose it privately through Tailscale,
use your own Tailscale Serve configuration to proxy to
`http://127.0.0.1:3000`; do not expose OR3 directly on a Tailscale IP without
matching its trusted-origin and HTTPS settings. The Cloud CLI intentionally
does not modify Tailscale state.

## Updates

The canonical procedure, including the development-image path for routine
source changes, is [Updating OR3](cloud-updates.md). Managed installations run
updates from the managed deployment directory:

```bash
npx @or3/cloud update
```

The CLI records the exact image version and digest, runs the service from a
digest-qualified reference, stops OR3 briefly to make a consistent `/data`
backup, waits for Compose and deep health, and verifies the image of the
running container before it commits state. It keeps the previous image/data
snapshot as the immediate rollback point. Failures before the target can accept writes can restore the known-good source
automatically. Once the target starts, failed verification preserves the journal
for explicit recovery: inspect `recover --dry-run`, then choose `recover --finish`
for a proven replacement or `recover --restore --yes` to discard later writes
and return to the recorded snapshot.

On new managed Linux deployments using a local Docker socket, the same update
flow is also available to super admins at **Admin → Operations → Dashboard
Update** only after the exact operator image/mount/user bridge probe succeeds.
Existing deployments gain the card after one normal CLI update; unsupported,
rootless, remote, or inaccessible socket setups remain CLI-only. The separate
operator runtime installs the exact npm package with lifecycle scripts disabled,
then verifies its registry signature, exact SLSA bundle, source repository,
tagged release ref, and release workflow before executing the updater. The
signed package pins both the application and operator container digests; a
replaced GHCR version tag is rejected before startup. A stale dashboard-owned
operation recovers through its exact target CLI; a manual/unowned operation
remains locked for host-side `npx @or3/cloud recover`.

For adopted legacy volumes owned by an older runtime UID, the updater changes
only the volume mount root and re-extracts the checksummed backup as the target
runtime user. It never applies a recursive ownership rewrite. The recorded root owner, image, configuration, and backup remain recovery
material. A failure after target startup requires the explicit recovery choice
above because new writes may have been accepted.

To target a specific published version:

```bash
npx --yes @or3/cloud@<exact-version> update --to <exact-version>
```

The package version and `--to` version must match because the CLI installs the
Compose/Caddy assets shipped with that exact image release.

Do not use `docker compose down --volumes` during normal operation or upgrades;
that deletes the authentication database, SQLite data, and uploaded files.

## Backups and recovery

Create a verified archive:

```bash
npx @or3/cloud backup
```

The archive contains account, conversation, uploaded-file data, and protected
credential state. Its manifest is authenticated with a deployment-local key,
so restore/export refuses a modified or foreign archive. Treat it like a
password database: keep it owner-only and copy it to encrypted,
access-controlled off-host storage (for example an encrypted backup volume or
an access-controlled object store). A same-host snapshot does not protect
against disk loss. Restore and rollback first journal a verified pre-mutation
snapshot. If replacement fails after mutation, the CLI attempts to restore that
snapshot. Automatic recovery can also fail and may require manual action. Preserve
the journal, backups and error details, and verify recovery status and restored
data before resuming normal service.
Older backups without a full-inspection marker are preserved but do not count
as complete recovery points or authorize a purge. Create a new verified backup
and export after upgrading. A saved configuration that requires the managed
vault must have an authenticated vault archive for restore or rollback.
For the supported filesystem profile, these operations require the existing
app container and, when enabled, the managed vault container and custody
volumes. They refuse changed startup settings, uncaptured mounts, temporary
overlays and volume subdirectories. A missing container or lost vault custody
needs a separate recovery procedure; do not create empty vault volumes to
work around the refusal.
Restore requires explicit confirmation:

```bash
npx @or3/cloud restore <backup-id> --yes
npx @or3/cloud rollback --yes
```

The archive deliberately does not contain the deployment's authentication key.
Keep an owner-only copy of `.or3-cloud/backup-auth.key` in an encrypted secret
store separate from the archive, then restore that key into the recovered
deployment before using an off-host backup.

Before a restore drill or host replacement, confirm a supported isolated managed
deployment that satisfies the archive's authentication and compatibility checks,
including mode, Compose project, volume identities, port, domain and applicable
deployment ID. The separate authentication key alone is insufficient. Keep the
target isolated from production traffic, resource collisions and external side
effects even where identity values must match. Do not edit authenticated archives
or managed state to bypass a mismatch; resolve the supported reconstruction
procedure before retiring the source.

Rollback restores the data snapshot associated with the previous version and
can discard writes made after that update. After either operation, verify
login, a conversation, and a previously uploaded file.

Before destroying a deployment, make one verified export on a different
filesystem (for example, an attached backup disk). The destination must be a
new directory so OR3 cannot merge secrets into unrelated files:

```bash
npx @or3/cloud backup list
npx @or3/cloud backup export <backup-id> /mnt/or3-backups/<backup-id>
```

Keep the export off-host. `remove --purge-data` is disabled until a qualified
procedure can reconstruct a managed deployment from that export; retaining an
export alone does not establish that the current CLI can recover it.

Protected rollback and pending-recovery backups cannot be removed by pruning,
including with `--force`. Force bypasses suspect-entry deferral so pruning can
remove eligible verified backups; suspect entries and protected recovery sources
remain excluded. Inspect the complete inventory and approve the exact deletions
before pruning.

To rotate the owner and admin passwords, run
`npx @or3/cloud credentials reset --yes`. The operation is journaled before
it changes data; if the host is interrupted, run `npx @or3/cloud recover` to
replay and verify the intended credentials entirely inside the deployment.
The command rotates the owner and admin credentials separately and invalidates
their existing sessions; save the new values in a password manager.

If a command is interrupted, the deployment is intentionally locked. Review
`doctor` and the printed logs, then inspect `npx @or3/cloud recover --dry-run`. Recovery finishes a proven
replacement or requires `recover --restore --yes` to restore a snapshot that
discards later writes; it clears the lock only after verification passes. Do not remove the lock
or state files manually. Dashboard-owned stale jobs can recover themselves
with their exact target CLI; recovery refuses to guess for any other operation.

## Adopt an existing generated deployment

Existing `create-or3-chat` projects are not overwritten. Adoption is limited
to the Basic Auth + SQLite + filesystem profile when the existing Compose
service and container use the matching authenticated published image. Standard
source-built `create-or3-chat` deployments are not qualified for this path;
keep them intact until a separate migration is reviewed and tested. For a
qualified source, the existing container must have a read-only root filesystem,
an unchanged writable layer, the image's original startup configuration, and
only its named `/data` mount. Temporary overlays outside `/tmp` and volume
subdirectories are refused because an archive of the volume root would miss
the data in use. Create a separate managed deployment:

```bash
npx @or3/cloud adopt \
  --from "$HOME/apps/or3-cloud" \
  "$HOME/apps/or3-cloud-managed"
```

Adoption inspects the source first, backs up `.env` and `/data`, preserves the
source directory, transfers data into a new named volume, and verifies deep
health before reporting success. Custom, Clerk/Convex, S3, or modified
provider layouts are refused before the source is stopped. Adoption also
refuses a source that may use a secret vault: it copies `/data`, not vault
custody. The resolved source Compose configuration must explicitly disable
the secret provider with `NUXT_SECRETS_PROVIDER=` and must not contain vault
mounts or a vault service. Keep a vault-bearing source intact until a separate
custody migration and recovery procedure has been reviewed and tested.
Only a single-service source is qualified; projects with Caddy or other
additional services need a separately reviewed migration.
Supported application encryption and API credentials are copied from the
source environment. Adoption refuses when any of those values differ between
the source file, resolved Compose configuration and existing container; it does
not print the values. The source must use the managed `/data/admin` and
`/data/extensions` paths and an explicit, already-used `OR3_INSTANCE_ID` for
plugin acquisition. It must use the supported `better-sqlite3` driver and
cannot contain application environment settings that the managed target does
not know how to preserve. Merely adding a new identity does not migrate records
created under a hostname-derived identity. Verify application features and
linked services before cutting over. If adoption is interrupted, inspect both
deployments: `recover --restore --yes` replays the source snapshot and can
discard newer writes on the target. Plain `recover` refuses this choice.

## Remote Connect scope

Remote OR3 Connect is withheld from this managed Cloud release. The
Cloudflare/domain/attestation operator flow and a disposable staging lifecycle
must pass before the production UI or beginner docs can offer it. Do not run a
generic `npx @or3/connect` command against a managed Cloud instance and do not
paste a URL/token workaround. To use an agent locally, run the coordinated
published release on that computer (see the [Connect release status](https://github.com/Saluana/or3-intern/blob/main/docs/connect-release-status.md)):

```bash
npx @or3/connect@0.1.3 intern
```

Add the resulting local Intern host through Agents → Connection settings. The
advanced source/operator reference is [OR3 Connect](../public/_documentation/cloud/or3-connect.md).

## Troubleshooting

```bash
npx @or3/cloud doctor
```

The doctor checks Docker, Compose, file permissions, image/state consistency,
deep health, loopback binding, public DNS, and Caddy ports. It reports the
required nftables/UFW rules but never changes them.

If Docker cannot resolve `registry.npmjs.org` or GHCR while the host can, test
Docker DNS first:

```bash
docker run --rm busybox nslookup registry.npmjs.org
```

Correct Docker's resolver and retry. Do not delete the managed directory or its
named volume when a pull fails. Keep the `.or3-cloud/operations` record and
run the diagnostics command printed by the CLI.

## Developer/source installation

If you need editable application source, custom providers, or a non-default
backend, clone the repository and use the existing source-local wizard. That
path is for contributors and advanced deployments; normal local/VPS operation
should use `@or3/cloud`.

For the source deployment environment matrix, see the
[Environment and Provider Settings Reference](../public/_documentation/cloud/environment-reference.md).
