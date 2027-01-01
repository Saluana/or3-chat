# Updating OR3

This is the canonical update guide. Every other document should point here
instead of repeating an update procedure. It covers four different things that
are often all called "updating":

- **Updating a local Git checkout** — getting the newest source on your computer.
- **Publishing a Docker image** — building and storing a tested container image.
- **Updating a running server** — replacing the container that serves your app.
- **Publishing a stable release** — the deliberate public release ceremony.

**Normal update:** if you just want your running application to reflect small
source changes, use [Normal update](#normal-update). Everything else in this
guide is reference material for the uncommon cases.

For the custom, operator-managed or3.chat installation only, follow the
[hosted UI release runbook](production-ui.md). It uses a separate app image
override and release lock. Never use that helper on a managed installation.

## Normal update

The repository has two supported deployment shapes:

| Deployment | How it gets a new version | When to use it |
|---|---|---|
| **Development deployment** — a plain Docker Compose project created from `compose.dev.yaml` | A push to `or3-cloud` that changes runtime files builds, smoke-tests, and publishes a development image; you point the deployment at the new exact digest | Day-to-day application changes you want to see running quickly |
| **Managed deployment** — created by `npx @or3/cloud init` (CLI or dashboard updates) | Only published stable releases, verified against the signed `@or3/cloud` package | Production, once changes are done |

The managed installer deliberately refuses development images: its update path
is bound to the exact image digests signed into each published `@or3/cloud`
version. That is a security property, not an obstacle to work around. Never use
`OR3_CLOUD_TEST_IMAGE`, `OR3_CLOUD_SKIP_PULL`, or a hand-edited generated
`compose.yaml` on a managed deployment.

The recommended routine path for application changes is the development
deployment:

```text
edit code → push to or3-cloud → Checks workflow (type-check + core tests)
          → Development image job builds once and smoke-tests it
          → image digest published → update the development deployment by digest
```

A managed production deployment is updated the same day only when the change
has an official stable release (see [Stable release](#e-stable-release)).

## A. Which update method applies?

| I want to… | Method | Where it runs |
|---|---|---|
| Get the newest source locally | `git pull` in the checkout | Your computer |
| Publish a testable development image | Push to `or3-cloud` (or manually dispatch **Checks**) | GitHub Actions |
| Update a Docker Compose development deployment | Pull and recreate with an exact digest | The server |
| Update a managed `@or3/cloud` or dashboard installation | `npx --yes @or3/cloud@<version> update --to <version>` from a published stable release | The server |
| Publish an official stable release | **Qualify OR3 Cloud Candidate**, tag, **Release OR3 Cloud** | GitHub Actions and npm |

Short definitions:

- **Image tag** — a human-readable name such as `ghcr.io/saluana/or3-chat:dev-amd64`
  or `ghcr.io/saluana/or3-chat:0.1.63`. A tag can, in principle, be reassigned.
- **Image digest** — the immutable `sha256:…` content address of one exact
  image build, written `ghcr.io/saluana/or3-chat@sha256:…`. Deployments should
  use digests so nobody can swap what runs on the server.
- **Stable release** — a versioned image plus an `@or3/cloud` npm package whose
  metadata pins that image digest. Only stable releases are accepted by managed
  installations.

## B. Making a normal application change

### 1. Enter the repository and check for uncommitted work

Run these on **your computer**:

```bash
cd ~/Documents/or3/or3-chat
git status
```

If `git status` shows changes, commit them or `git stash push -m "work in
progress"` before updating the branch. Never discard local work to make an
update succeed.

### 2. Update the branch safely

```bash
git switch or3-cloud
git pull --rebase origin or3-cloud
```

The default branch is `or3-cloud`. Pull before you start so your change lands on
the newest source. If `git stash` was used, restore it with `git stash pop`
after the pull.

### 3. Make and test the change

```bash
bun install                    # only when dependencies changed
bun run type-check
bun run test                   # the same core tests the CI gate runs
```

Preview the affected tests while iterating. Shared changes can select every non-live Vitest project.

```bash
bun run test:changed --list    # preview the selection and any full fallback
bun run test:changed           # run the selected non-live tests
bun run lint:changed -- <files>
```

Sensitive changes (database migrations, authentication, storage, installer or
update logic, runtime dependencies) should also run the relevant deeper suite
from [Extended validation](#running-deeper-checks-on-demand) before reaching
production.

`bun install` and `bun run dev` operate on this local checkout and its installed
dependencies — not the latest npm release and not the VPS image. Use the pinned
toolchain in the repository (`packageManager`/`bun.lock`); `bun run dev` serves
the source in this working tree. If the dependency tree looks broken, scope the
diagnosis before changing anything:

```bash
bun install --frozen-lockfile    # reproduce the pinned tree
bun pm ls                        # inspect resolved first-party packages
```

Only reinstall the specific package that is wrong. Do not delete `bun.lock`,
`package.json`, or source files to work around a dependency error.

### 4. Commit and push

```bash
git add -A
git commit -m "[Type] Short note on changes."
git push origin or3-cloud
```

Direct pushes and merged pull requests both end in the same place: a new commit
on `or3-cloud`.

### 5. What runs automatically

Pushing to `or3-cloud` starts the **Checks** workflow
(`.github/workflows/tests.yml`):

- **Core checks** (required gate): type-check, core tests, changed-file lint,
  documentation, Vitest project discovery and banned-import checks. The Chat
  tools browser job also verifies Home widget containment when selected.
- **Contracts and compatibility** (runs in parallel, does not gate the image):
  script and release-policy tests, Cloud package contracts, plugin
  compatibility checks.
- **Development image** (only after **Core checks** passes): builds one
  `linux/amd64` image from the Dockerfile, starts that exact digest with
  disposable credentials and storage, waits for `/api/health?deep=true`, runs
  the sign-in + SQLite sync + file upload smoke, then publishes:

```text
ghcr.io/saluana/or3-chat:dev-<first-12-characters-of-the-commit>-<arch>
ghcr.io/saluana/or3-chat:dev-<arch>   (moving tag advanced only after the smoke passes)
```

When a merged pull request was up to date and its tested tree is identical to
the merge, the push reuses those results: the check jobs pass with their steps
skipped, and the image still builds. Lockfile changes and any doubt run
everything.

`<arch>` is `amd64` or `arm64`. The immutable tag and the moving tag are
architecture-scoped, so an AMD64 build can never be reused or served as ARM64.

This workflow never publishes npm packages, never creates release tags, and
never touches a running server. Pull requests do not publish images; merge into
`or3-cloud` (or push) to get one.

You can also run it manually: **Actions → Checks → Run workflow**, and
optionally choose `linux/arm64` instead of the default `linux/amd64`. Use the
architecture of the server you deploy to. Any selected branch can qualify
its commit-scoped image. Only `or3-cloud` advances the shared `dev-<arch>` tag.

### 6. Find the image digest

Open **Actions → Checks → the run for your commit → Development image job →
Summary**. The summary lists:

- the source commit,
- the target architecture,
- the immutable reference
  `ghcr.io/saluana/or3-chat:dev-<sha>-<arch>@sha256:<digest>`,
- the checks that ran,
- the next command for the server.

The same digest is available from any machine that can read the registry
(`dev-amd64` or `dev-arm64` for the architecture you deployed):

```bash
docker buildx imagetools inspect ghcr.io/saluana/or3-chat:dev-amd64
```

### 7. Version bumps and tags

Ordinary development updates need **no version bump and no Git tag**. The image
is identified by the source commit and its digest. Version bumps and `v<version>`
tags exist only for stable releases, and only when the managed installer must
consume the change.

## C. Updating the running container

### One-time setup: a development deployment

Do this **once** on the server. It creates a dedicated plain Compose project;
it is not a managed `@or3/cloud` deployment. Substitute `/srv/or3-dev` with the
directory you want.

1. On the **server**, create the directory and copy `compose.dev.yaml` from the
   repository into it.

2. Create `/srv/or3-dev/.env` (owner-only). Generate real secret values with
   `openssl rand -hex 32` and replace every `<...>` placeholder:

```bash
cat > /srv/or3-dev/.env <<'EOF'
# Compose reads this name from .env automatically.
COMPOSE_FILE=compose.dev.yaml

# Exact image digest from the Checks workflow summary.
OR3_IMAGE=ghcr.io/saluana/or3-chat@sha256:<digest>
OR3_PORT=3100

# Fixed supported profile: Basic Auth + SQLite + filesystem storage.
SSR_AUTH_ENABLED=true
AUTH_PROVIDER=basic-auth
OR3_AUTH_PROVIDER=basic-auth
OR3_GUEST_ACCESS_ENABLED=false
OR3_AUTH_REGISTRATION_MODE=invite_only
OR3_AUTH_AUTO_PROVISION=false
OR3_BASIC_AUTH_JWT_SECRET=<openssl rand -hex 32>
OR3_BASIC_AUTH_REFRESH_SECRET=<openssl rand -hex 32>
OR3_BASIC_AUTH_BOOTSTRAP_EMAIL=you@example.com
OR3_BASIC_AUTH_BOOTSTRAP_PASSWORD=<strong owner password>
OR3_ADMIN_USERNAME=you@example.com
OR3_ADMIN_PASSWORD=<strong admin password>
OR3_ADMIN_JWT_SECRET=<openssl rand -hex 32>
OR3_SYNC_ENABLED=true
OR3_CLOUD_SYNC_ENABLED=true
OR3_SYNC_PROVIDER=sqlite
OR3_STORAGE_ENABLED=true
OR3_CLOUD_STORAGE_ENABLED=true
NUXT_PUBLIC_STORAGE_PROVIDER=fs
OR3_STORAGE_FS_TOKEN_SECRET=<openssl rand -hex 32>
EOF
chmod 600 /srv/or3-dev/.env
```

3. Start it **on the server**:

```bash
cd /srv/or3-dev
docker compose pull or3
docker compose up -d --wait --wait-timeout 180 or3
curl --fail --silent --show-error 'http://127.0.0.1:3100/api/health?deep=true'
```

The deep health response must contain `"status":"ok"`. Data lives in the
`or3-dev-data` Docker volume and survives image updates. The port is bound to
`127.0.0.1`; reach it through an SSH tunnel or add a reverse proxy if you need
remote access. This project is not managed, so `npx @or3/cloud backup` does not
apply to it; if you need a snapshot, stop the service briefly and archive the
volume contents instead of deleting or recreating the volume.

### Routine update: replace the image

Run every command in the development deployment directory **on the server**
unless stated otherwise.

1. Record what is running now, so you can go back:

```bash
cd /srv/or3-dev
grep '^OR3_IMAGE=' .env
docker compose ps or3
```

2. On **your computer**, confirm the new immutable reference in the **Checks**
   workflow summary (see [B6](#6-find-the-image-digest)).

3. On the **server**, put the new digest in `.env`:

```bash
cd /srv/or3-dev
# Edit .env and set OR3_IMAGE=ghcr.io/saluana/or3-chat@sha256:<new-digest>
sed -i 's|^OR3_IMAGE=.*|OR3_IMAGE=ghcr.io/saluana/or3-chat@sha256:<new-digest>|' .env
```

4. Pull and recreate the service. A restart alone does **not** install a newly
   published image, and `git pull` alone changes nothing on the server:

```bash
docker compose pull or3
docker compose up -d --wait --wait-timeout 180 or3
```

5. Verify the exact image and the application:

```bash
container="$(docker compose ps -q or3)"
docker inspect --format '{{.Config.Image}}' "$container"
docker inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$container"
curl --fail --silent --show-error 'http://127.0.0.1:3100/api/health?deep=true'
docker compose logs --tail 100 or3
```

`.Config.Image` must show the digest you set. To roll back, set `OR3_IMAGE` back
to the previous digest and repeat step 4; the data volume is untouched.

### Updating a managed installation

Managed installations (CLI or dashboard) update only from a published stable
release. Run these on the **server**, in the managed deployment directory:

```bash
cd /path/to/managed-deployment
npx @or3/cloud status
npx @or3/cloud doctor
npx @or3/cloud backup
npx --yes @or3/cloud@<version> update --to <version>
npx @or3/cloud verify
```

The package version and `--to` version must match; that is how the CLI installs
the exact Compose/Caddy assets that belong to the image. The updater records the
previous image and data snapshot as its immediate rollback point.

For a dashboard-capable deployment, **Admin → Operations → Dashboard Update**
performs the same exact-version update. Do not mix CLI update commands with
hand-edited generated Compose files.

## D. Updating dependencies

The repository intentionally has two dependency files:

| File | Consumer | Command |
|---|---|---|
| `bun.lock` | contributors, local dev, tests | `bun install` |
| `package-lock.json` | the Docker fixed-profile build | maintained through `bun run check:lock-drift` and the Dockerfile's `scripts/docker/prepare-manifest.mjs` |

When you change `package.json`:

1. Update the contributor tree and lockfile with Bun:

```bash
bun install
```

2. Confirm the fixed-profile lock still matches the pruned manifest:

```bash
bun run check:lock-drift
bun run release:cloud:check
bun run cloud:package:check
```

3. If a first-party provider version changed, update
   `packages/create-or3-chat/first-party-versions.json` and verify the exact
   versions exist on npm before building an image:

```bash
npm view or3-provider-basic-auth@<version> version
npm view or3-provider-sqlite@<version> version
npm view or3-provider-fs@<version> version
```

A dependency change always requires a new image build (push to `or3-cloud` and
let the **Development image** job build it). Do not substitute a Bun-built
artifact for the Docker/npm-built one. For production, add the relevant
security and compatibility checks from **Extended validation** or the stable
candidate workflow before publishing; the build is not a substitute for them.

## E. Stable release

This is **not** the procedure for ordinary development updates. A stable release
is required only when a managed installation must receive the change, or when
you want a public versioned artifact. The detailed authority for the release
ceremony is [Releasing OR3 Cloud](releasing.md); the short version is:

1. **Prepare the version** in a clean worktree. The same version must appear in
   the root `package.json`, root lock metadata, `packages/or3-cloud/package.json`,
   and `packages/or3-cloud/src/package-info.ts`.

2. **Qualify the candidate** with **Qualify OR3 Cloud Candidate** on the exact
   commit (`workflow_dispatch`). It rejects used versions, builds both
   multi-architecture images once, and runs the deeper checks: package binding,
   manifest and anonymous-pull contracts, security scans, ARM runtime,
   upgrade/rollback/persistence lifecycle, and a receipt retained by the
   successful Actions run. It cannot
   publish npm or stable image tags.

3. **Review the result**, including the receipt digests and any migration or
   rollback warnings. The commit must be in `or3-cloud` history or on the
   protected release branch used for qualification.

4. **Promote and publish** by pushing the matching tag (`git tag v<version>`,
   `git push origin v<version>`). **Release OR3 Cloud** promotes the exact
   qualified digests without rebuilding and publishes the exact qualified
   tarball as `@or3/cloud@<version>`.

5. **Confirm publication**: the npm job verifies the exact version, integrity,
   and `npx` invocation, and reports both image digests.

6. **Update managed installations** with the exact-version CLI command shown in
   [Updating a managed installation](#updating-a-managed-installation).

Failed candidate verification reuses the already-built digests: use GitHub's
**Re-run failed jobs**, not a new build. A source change requires a new version.

## F. Recovery and troubleshooting

### CI passed, but no new image appeared

- The **Development image** job runs only on a push to `or3-cloud` or a manual
  **Checks** dispatch, and only when the push changed runtime files. Markdown
  changes outside `public/` (for example `docs/` or `README.md`) do not build an
  image.
- Check the **Core checks** job result first. If it failed, the image job is
  skipped by design.
- Check the **Development image** job summary for the digest. If the commit's
  `dev-<sha>-<arch>` tag already existed with the same revision, the job reuses
  it instead of rebuilding.

### An image was published, but the server still runs the old version

- `docker compose restart` and `git pull` never install a new image.
- The development deployment changes only when `.env` points at the new digest
  and you run `docker compose pull or3` followed by
  `docker compose up -d --wait or3`.
- Managed installations change only through the exact-version `@or3/cloud`
  updater. Installing a development image on a managed deployment is not
  supported.

### The new container fails to start

```bash
cd /srv/or3-dev
docker compose ps -a or3
docker compose logs --tail 200 or3
```

Then restore the previous `OR3_IMAGE` digest and run step 4 again. Common causes
are missing secrets in `.env`, a typo in the digest, or a volume permission
change. The container runs as non-root; the Dockerfile seeds `/data` for it.

### Health or readiness checks fail

```bash
curl --silent --show-error 'http://127.0.0.1:3100/api/health?deep=true'
docker compose logs --tail 200 or3
```

`"status":"degraded"` means at least one configured provider is not healthy
(for example missing SQLite or storage settings); HTTP 200 alone is not enough.
Do not delete the data volume to "clean" a failing start.

### Registry authentication or image pulling fails

- Public GHCR packages pull anonymously. For a private package, run
  `docker login ghcr.io` on the server with a token that can read packages.
- `manifest unknown` usually means a typo in the tag or digest, or a digest from
  a canceled run that never finished publishing.
- For managed updates, run the exact-version CLI so the digest and generated
  assets match.

### A late verification step fails

- Development images: re-run only the failed **Smoke-test the development
  image** or **Advance the development tag** job. The image build is retained,
  so the retry reuses the same digest.
- Stable candidates: use **Re-run failed jobs**. Do not rebuild, do not change
  the source, and do not reuse a version.
- Publication succeeded but post-publication verification failed: the artifacts
  are public; correct the problem with a new patch version instead of trying to
  overwrite them.

### Backup history, trust, and cleanup warnings

`npx @or3/cloud backup list` classifies every entry in the backup store rather
than aborting on the unusual ones:

- `verified` — has a valid deployment authentication tag and matching checksums;
  this is the only trust level that restore, export, and recovery accept.
- `legacy-unsigned` — a `backup-*` directory with no `manifest.auth`, kept from
  before authentication tags existed.
- `legacy-adoption` — an `adopt-source-*` directory left by an adoption.
- `unsupported` — a manifest schema newer than this CLI understands.
- `invalid` / `unreadable` — unreadable metadata, a bad tag, a checksum
  mismatch, or an entry that is not a regular directory.

Preserved entries are never signed automatically. To obtain a trusted restore
point from a store that only has legacy history, create a fresh backup of the
current healthy deployment. `backup list --json` prints the same classification
as one parseable object. `npx @or3/cloud backup prune` protects the rollback
point, the pending update snapshot, and every restore/rollback source; when a
suspect entry is present it reports a specific blocked result and deletes
nothing. `--force --yes` skips the suspect-entry deferral but cannot remove a
protected recovery source.

An update commits its terminal result before optional cleanup. If retention or
the operation-mirror delete fails after the application is healthy, the update
prints a maintenance warning, still exits successfully, and never recreates a
pending operation or restores old data. Re-run `npx @or3/cloud backup list` to
inspect what cleanup left behind.

### Disk space and old images

An update is refused before any downtime when the backup filesystem has less
than 2 GiB free (`backup-filesystem-space-insufficient`), and prints a warning
below 4 GiB. Free space, then retry. Backups and unused Docker images are the
usual causes.

After a successful update, the updater removes published OR3 images that no
container on the host uses. It keeps the new release, the rollback release and
their operator images, never forces a removal, and never fails the update.
Restoring an older backup downloads its image again. With
`OR3_CLOUD_SKIP_PULL=true` every image is kept.

### Compatibility bridge (managed state schema 1 → 2)

The incarnation candidate **reads** managed `state.json` schemas 1 and 2
and **writes schema 2**, requiring source 0.1.116 or newer when migrating schema 1. The published 0.1.116 CLI remains the schema-1 compatibility bridge. The writer declares
`or3Cloud.stateSchema` in its package metadata; only such a release migrates a
settled schema-1 deployment, and only when the deployment's source is at or
above the declared `dashboardUpdateMinimumSourceVersion` bridge. Migration and
its initial pending update are one atomic write, so an empty new-format state is
never published. A bridge CLI refuses to mutate state written by a newer schema
and points at the compatible exact-target CLI. Do not edit, delete, or
hand-migrate `.or3-cloud/state.json`.

### Previewing and recovering an interrupted update

Managed update failures are explicit and previewable:

```bash
npx @or3/cloud recover --dry-run   # explain source/target, phase, evidence, actions
npx @or3/cloud recover --finish    # adopt a proven completed target, keep its writes
npx @or3/cloud recover --restore --yes   # return to the recorded snapshot (discards later writes)
```

- `recover --finish` only succeeds when the update recorded a durable
  target-ready milestone and the live target still matches it (exact image,
  observed container, unchanged configuration/assets, SQLite integrity and
  ownership, authenticated rollback snapshot, and mode-appropriate deep
  health). A crash before that milestone cannot be finished from health alone.
- `recover --restore --yes` takes precedence over finish, so a target-ready
  journal can always be returned to its recorded snapshot explicitly.
- Plain `recover` finishes proven non-destructive work and otherwise prints the
  assessment; it never silently restores data. A deployment that may have
  replaced data without completion proof requires the explicit
  `recover --restore --yes` choice, which names the snapshot and its data-loss
  boundary.
- Updates first start a qualified candidate in immutable health-only validation (`OR3_CLOUD_UPDATE_VALIDATION=true`). Only exact health GET/HEAD routes run; application requests and background delivery are disabled. A failed validation with matching container/image/mode proof automatically restores the authenticated source and returns an update failure. Missing proof leaves explicit recovery.
- Before removing validation mode, the CLI journals that admission may open and recreates the process. Any later failure preserves the journal and requires explicit recovery. `recover --restore --yes` first captures and authenticates current stopped data, then discards all post-snapshot server changes.
- While an incomplete operation is recorded, `start` and `restart` refuse and
  direct you to recovery; `stop`, `status`, `logs`, `doctor`, and
  `verify --read-only` remain available. `status --json` emits a public
  projection that never includes credential-reset payloads or raw configuration.
- `update --dry-run` previews the same assessment the real update runs under the
  lease and refuses before any pull or data change when a blocker is present. A
  required asset the CLI cannot read is a blocker, not a silent "unchanged".
  Preview uses the read-only daemon/architecture probe when Docker is available
  and only marks checks that need a real pull or writable probe as deferred.
- The dashboard update preview calls the versioned `/v2/preview` operator route.
  A preview failure is surfaced with a retry path rather than hidden; the update
  action stays available because execution revalidates every check.
- With `--json`, `update` and `recover` write exactly one
  `or3-operation-result` object to stdout for success, no-op, blocked, and
  failure, and route all progress to stderr. Post-commit maintenance warnings are
  persisted into the receipt so a reload still shows them.
- Read-only verification distinguishes deliberately skipped checks
  (`deferred`: login/storage, SQLite inspection, log scanning) from failures, so
  a read-only run only exits nonzero for an actual failure. `status` still
  reports readable state when the managed `.env` is unreadable.

### Completing a recorded operator handoff

If the application update is complete but `recover --dry-run` reports
`reconcile-handoff` with `dataLoss: false`, use the corrected exact CLI even
while the previous application image is running:

```sh
npx --yes @or3/cloud@0.1.129 recover --dry-run
npx --yes @or3/cloud@0.1.129 recover --finish
npx --yes @or3/cloud@0.1.129 recover --dry-run
npx --yes @or3/cloud@0.1.129 doctor
```

The finish command schedules the recorded operator job; completion is
asynchronous. Wait for recovery to report no pending handoff before a fresh
backup or update. The helper keeps deployment configuration and assets
read-only, writes its lease and verified receipt under `.or3-cloud`, and
replaces only the operator. It preserves the application, its data and the
rollback point. A healthy successor or a succeeded job alone does not prove
that the receipt was verified. Do not delete the receipt or lease, edit managed
state, or restore application data to clear a handoff. If it remains pending,
retain recovery material and inspect the helper's bounded logs while it exists.

### Restoring a previous version

- Development deployment: set `OR3_IMAGE` back to the previously recorded
  digest and repeat the pull/recreate steps.
- Managed deployment: `npx @or3/cloud rollback --yes` restores the immediately
  preceding update point (one step only). It also restores the data snapshot
  taken before that update, so it discards writes made after the update.
- An older image alone cannot reverse a database migration. If schema or data
  changed, use the supported backup/restore flow and read the warnings before
  confirming a destructive restore.

The published 0.1.90 image predates vault support. Its backups may omit the
secrets-provider setting and vault archive. Recovery recognizes only that exact
published image digest, with an authenticated configuration containing unique,
unambiguous assignments and no runtime secrets overrides. Rebuilt images,
other releases with an absent setting, and ambiguous configurations still
require vault coverage. Rollback preserves any vault custody volumes created
by the newer release.

**Never** run `docker compose down --volumes` or delete the application volume
as an update or troubleshooting step. That deletes the authentication database,
SQLite data, and uploaded files.

## Running deeper checks on demand

Go to **Actions → Extended validation → Run workflow** and pick a suite:

- `tests` — full test suite, browser suites, and full-project lint.
- `lint` — full-project ESLint only.
- `performance` — strict performance budgets and production build budgets.
  The populated-workspace gate uses the existing deep-release comparison:
  absolute budgets first, with a same-runner comparison against the preceding
  commit when both exceed a limit. A regression above 10% still fails.
- `plugin-runtime` — full plugin compatibility and static generation.
- `deployment` — complete disposable Cloud deployment lifecycle.
- `dashboard-recovery` — interrupt a published dashboard update, reject an
  unproven finish, explicitly restore its snapshot, and verify the source.
- `all` — everything above.

The same suites run on the weekday schedule. They are intentionally not part of
the routine deployment path; run the relevant one when a change touches a
sensitive subsystem or before a stable release.

## Choosing checks against the deployed revision

The routine path always runs type-check, core tests, changed-file lint, and the
development image smoke. Extra checks are selected by what changed:

- Database migrations, authentication, storage, installer/update logic, or
  runtime dependencies: run the relevant **Extended validation** suite.
- Any change that will reach a managed production deployment: compare the
  revision that is actually deployed with the revision you intend to deploy,
  not just the last commit. Read the deployed revision from the running
  container label:

```bash
container="$(docker compose ps -q or3)"
docker inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$container"
```

Then diff locally from that revision to the target commit and run the extended
suite if any sensitive subsystem appears:

```bash
git diff <deployed-revision>..<target-commit> --stat
```

If the deployed revision is unknown or no longer available locally, treat the
change as potentially sensitive and run the relevant suite instead of assuming
nothing important changed.

## Related

- [Installation and operations](installation.md)
- [Releasing OR3 Cloud](releasing.md)
- [Cloud package README](../packages/or3-cloud/README.md)
- [Deployment and operations](../public/_documentation/cloud/deployment-operations.md)

## Convex source backends

An editable source checkout connected to Convex uses the automatic backend
update described in [Convex provider](../public/_documentation/cloud/provider-convex.md#automatic-source-updates).
After updating source and dependencies, `bun run dev` or `bun run preview`
updates and verifies the matching backend before starting OR3. Configure the
exact deployment credential once. Normal restarts skip deployment when the
backend already matches; builds remain network independent.

The managed `@or3/cloud` profile uses SQLite and has no Convex backend to
update. Existing source customizations may require one deliberate template
merge. Keep the source backup and any independent Convex database backup until
acceptance. A source/app rollback never silently rolls back a remote backend.

### First-incarnation legacy snapshot rollback qualification

The candidate implements policy `legacy-032-rollback-v1` solely for its immediate
managed Basic Auth + SQLite + filesystem pre-update snapshot of published
0.1.116 / SQLite 0.0.29 with the complete 032 ledger. The allowlisted published
image index is `sha256:f7e6c507f2fb944c91f285e976b69b578ff9a24cdb8ceeaf22db7e22c79de692`;
its amd64/arm64 manifests are checked separately. A version label or missing
reset helper never grants eligibility. Offline read-only inspection checks the
ledger/schema and original database/sidecar hashes before startup. The old DB
is neither reset nor migrated. Arbitrary incapable `restore` remains refused.

**Publication remains blocked** until exact provider, native-image, browser
downgrade-fence and re-upgrade qualification pass together. Earlier SQLite
0.0.30 profiles remain incarnation-unqualified; the pinned published 0.0.43
Basic profile advertises testable capabilities for this mandatory workflow. The code
and a fake-Docker test are not a release receipt. Clerk/S3 is not qualified.

Once qualified, `rollback --yes` accepts loss of **all server changes** after
the displayed snapshot timestamp, preserves and pins abandoned current data,
restores the authenticated source/config/assets and exact old digest, then
consumes that rollback point at terminal commit. `status` and `doctor` report
legacy snapshot compatibility as a warning, never incarnation certification.
Use the new exact CLI for restart/recovery even while the old image is running;
the old schema-1 writer must refuse mutation of schema 2. Keep both pinned
histories. If old startup may already have served writes, repeated destructive
legacy recovery is refused rather than silently rewinding it again.

Re-upgrade takes a fresh snapshot of the restored server, runs normal 033–036
startup migrations behind validation admission and verifies a fresh incarnation
before normal startup. Old browser bundles retain legacy limitations; newer
bundles preserve abandoned history for review and must never replay it into the
old server. Export important work; never clear site data. Vault key custody is
preserved, not rewound; external storage/services retain their documented limits.
