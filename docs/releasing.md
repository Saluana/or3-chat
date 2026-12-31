# Releasing OR3 Cloud

This document covers the **stable release** ceremony only. Ordinary development
updates do not need a version bump, an npm publication, or this workflow; use
the development image path in [Updating OR3](cloud-updates.md).

Normal OR3 Cloud releases publish a versioned application image, a separate
digest-pinned dashboard-operator image, and the operator package. The release
version must match in:

- `package.json` at the repository root;
- root version metadata in `package-lock.json` (both Docker profiles inherit it);
- `packages/or3-cloud/package.json`;
- `packages/or3-cloud/src/package-info.ts` (`PACKAGE_VERSION`);
- `ghcr.io/saluana/or3-chat:<version>` and
  `ghcr.io/saluana/or3-chat:<version>-operator`; and
- the tag `v<version>`.

Published npm versions and image tags are immutable. Never force-move a tag or
republish a version with different contents.

The detailed acceptance inventory is the [Cloud release checklist](cloud-release-checklist.md).

## CI lanes

After checkout, local actions in `.github/actions` share the frozen install,
read-only Bun cache restore and Chromium setup. Keep registry credentials,
cache writes and release permissions in the calling workflows. When changing
these actions, run the workflow and browser setup tests in
`packages/or3-cloud/test/security-assets.test.ts`.

The **Checks** workflow (`.github/workflows/tests.yml`) separates a fast source
gate from compatibility checks and from image publication:

- **Core checks** is the blocking gate: type-check, core tests, changed-file
  lint, documentation, Vitest project discovery, and banned-import checks. The
  Chat tools browser job also runs the offline Home widget containment checks.
  Chat and OpenAI browser harnesses run for application, auth, shared runtime,
  harness or dependency changes and on manual dispatch. Docs-only and CLI-only
  changes skip them.
- **Contracts and compatibility** runs in parallel: script and release-policy
  tests, Cloud package contracts, and plugin compatibility checks. It does not
  gate development images.
- **Development image** runs after **Core checks** on trusted `or3-cloud`
  pushes and manual dispatches. It builds one image and smoke-tests its exact
  digest. All branches can reuse the development build cache. Only `or3-cloud`
  exports new layers to that cache. After its smoke passes, the branch advances
  `ghcr.io/saluana/or3-chat:dev-<arch>`. [Updating OR3](cloud-updates.md)

If `or3-cloud` branch protection is enabled, require **Checks / Core checks**.
Pull requests deliberately run the workflow even when a path filter would skip
the deeper suites, so a required status is never left pending.

Full-project lint, strict performance budgets, full tests, browser suites,
plugin-runtime matrices, static generation, and the disposable deployment
lifecycle live in **Extended validation**, which runs on weekday schedules and
on demand (`tests`, `release`, `lint`, `performance`, `plugin-runtime`,
`deployment`, `dashboard-recovery`, or `all`). The extra historical deployment
matrix runs nightly or with `deployment`, rather than as part of `all`.
A scheduled run is skipped when an earlier scheduled run already passed on the
same commit. When **Core checks** passed on that commit, its unit shards run only
the other Vitest projects. Manual runs always run what was asked.
Its unique pre-vault upgrade, adoption/failure cases and public Caddy overlay
remain covered there. The candidate lifecycle owns the one actual release-build
upgrade, authenticated backup, rollback, restart and persistence qualification.
The post-publication dashboard lifecycle stays separate: it verifies real npm
registry propagation and dashboard acquisition, which a local tarball cannot.

For routine release browsers, dispatch `suite=release` at the exact candidate
commit with `base_ref` set to the previous published tag. An absent, invalid or
non-ancestor baseline fails before suite selection. Sync recovery, workspace
backup imports, filesystem storage and admin authentication always run. Billing
and S3 run when their owning/shared paths change; schedules and `tests`/`all`
retain both. Use `include_s3=true` to require S3 regardless of selection; this is
required for 0.1.128 because its shared storage paths need S3 parity. For example:

```bash
gh workflow run extended-validation.yml --ref <release-branch> \
  -f suite=release -f base_ref=v0.1.127 -f include_s3=true
```

The candidate source-validation job owns the full Cloud CLI suite once. Checks,
the historical deployment job and final image-bound package use `check:smoke`
(typecheck, build, and the focused CLI contracts). The image-bound package still
asserts both digests and source SHA, packs the exact artifact, invokes its CLI
through the documentation checker, and feeds that tarball to the real lifecycle.
These jobs use the same source, dependencies and pinned Node/Bun; final binding
changes only package metadata. Do not run another local full CLI gate before the
candidate merely to duplicate its result.

Compare per-job and per-step durations with the previous candidate and Extended
validation runs, recording selected suites as well as runner time. Removing
three full CLI invocations and the routine historical image build reduces work;
percentage compute and wall-clock savings require measured runs, not estimates.
Package publication remains isolated in the candidate and tag
workflows below.

## Registry setup

Before the first release, create or verify the public `@or3` npm scope and
configure npm trusted publishing for `.github/workflows/release-cloud.yml`.
The workflow needs the repository's `id-token: write` permission and the npm
package must already be allowed to publish under the scope. Configure GHCR
write access for the repository and set the resulting
`ghcr.io/saluana/or3-chat` package visibility to **public** so a clean VPS can
pull it anonymously. These registry/account settings are external to this
repository and cannot be validated by local tests.

If trusted publishing is not configured yet, do not guess at credentials or
commit a token. Complete the npm/GHCR account setup first, then run the release
workflow. A one-time manual publication is only an operator decision; if used,
publish the exact `npm pack` artifact with `--access public` and never reuse the
version.

## Prepare and qualify before tagging

The candidate runs this focused source gate in its clean checkout. Run it
locally only for diagnosis when no equivalent candidate run is planned:

```bash
bun run release:prepare -- --version <version> --registry
```

This refuses dirty source, inconsistent versions (including lock metadata),
used Git/npm/GHCR versions, missing providers, package drift, failing Cloud and
release contract tests, type errors, or documentation drift. It writes a small
machine-readable report with per-check timings to
`output/release/preflight.json`. The candidate Docker build is the
authoritative production build; this gate does not build a second host copy.
Checks run with an isolated managed Basic Auth/SQLite/filesystem profile and
synthetic build credentials. The worktree must not contain local `.env` files.

The gate also checks the generated plugin compatibility inventory and the installed
SQLite/filesystem versions against the offline backup inspector's qualified profile.
When upgrading those providers, qualify
their actual migration history and update the inspector before building an image.

`OR3_DOCKER_PROFILE=clerk-sqlite-s3` is an experimental image build input, not a
release-qualified managed profile. The image includes S3 inspection helpers,
but they do not certify managed backup or restore until the lifecycle and
recovery paths are fully integrated and qualified. Do
not publish or deploy this profile based on a successful build alone. Candidate
promotion and the managed CLI still need profile-specific qualification.

The Basic profile uses `package-lock.json`. The Clerk profile inherits shared
records from it and pins the other npm records in
`package-lock.clerk-sqlite-s3.overlay.json`. Its SHA-256 covers the entire
reconstructed lock, including order, URLs and integrity hashes. Only the two
app release version fields are excluded. Docker uses this verified lock for
`npm ci`.

To update dependencies, keep a complete Clerk lock in a separate npm working
directory. Export it **before editing the Basic lock**, then update that full
lock against the Clerk manifest projected by `prepare-manifest.mjs` using the
Docker npm version. Once both profiles contain the intended pins, regenerate
and verify the overlay from the repository root.

```sh
OR3_DOCKER_PROFILE=clerk-sqlite-s3 bun scripts/release/check-lock-drift.mjs --emit-lock > /path/to/clerk/package-lock.json
# After updating the full Clerk and Basic npm locks:
bun scripts/docker/profile-lock.mjs record /path/to/clerk/package-lock.json
bun scripts/release/check-lock-drift.mjs
OR3_DOCKER_PROFILE=clerk-sqlite-s3 bun scripts/release/check-lock-drift.mjs
```


Use `--full` only for a local deep-validation run. The scheduled **Extended
validation** workflow owns full tests, browser suites, production asset
budgets, compatibility checks, and performance baselines outside the Cloud
release critical path.

Add the read-only readiness check before launching expensive work:

```bash
bun run release:prepare -- --version <version> --repository
```

`--repository` uses the GitHub CLI to inspect, without changing anything:
repository activity, the default-branch registration and enabled state of
`.github/workflows/release-cloud.yml` and `release-cloud-candidate.yml`,
required push permission, Actions enablement, registered runners, and the latest
candidate run. It never dispatches a workflow, changes a setting, or touches
billing. Facts it cannot read (including Actions billing/capacity) are reported
as `unknown`, never inferred as available. Blocked stages include the supported
administrator remedy. The result is recorded under `repositoryReadiness` in
`output/release/preflight.json`.

Then use GitHub Actions to manually run **Qualify OR3 Cloud Candidate** on the
exact intended branch/commit and enter the same version. Do not create the tag
yet. The workflow rejects used identities first, runs focused source checks,
then builds both multi-architecture images once. It stores their exact digests
and the digest-bound tarball, then runs manifest/anonymous-pull checks, security
scans, ARM runtime checks, and upgrade/rollback/restart/persistence checks as
independent jobs. The final job records immutable source/image/tarball
identities in `candidate-receipt.json` only after every required verifier
passes. The lifecycle job checks fresh desktop Chromium, mobile Chromium and
mobile WebKit hydration through the shipped Caddy proxy. It also runs the Basic
profile's owner sign-in, admin, storage and sign-out/re-login journey on the
disposable local deployment, binding the observed app, operator and CLI package
to its browser qualification artifact. Screenshots, traces and JSON results are
retained, including the full owner journey on failure. The disconnected owner's
first-run welcome must appear and dismiss through its public UI before the
journey continues; account-menu clicks after navigation and re-login verify
that onboarding does not block account access. This does not qualify authenticated public ingress or the Clerk/S3
profile. A browser timeout fails qualification; detached browser cleanup relies
on disposal of the hosted runner. The Basic lifecycle job also retains a
source, image, operator and package-bound result after the required steps. It
captures the previous release's image identities before updating and checks
them after recovery and rollback. Before updating, it reconciles a pending
handoff using the published 0.1.116 operator and exact candidate CLI, requiring
a verified matching receipt, a replaced operator, unchanged application,
configuration and rollback point, and an idempotent repeat. Its retained
`.or3-smoke-handoff.json` records those results. Dashboard qualification with
managed state requires the matching verified handoff receipt and a reachable
successor; a succeeded job alone cannot pass. Its restart uses the candidate managed CLI, and
its target-ready interruption is a synthetic journal fixture; neither alone
establishes managed restart or crash-time evidence generation. The receipt job
validates and retains the six Basic qualification files as a current-run Actions
artifact. The existing schema-1 registry receipt does not bind their hashes; on
a rerun, any reused receipt must identify the same run as the retained files.
It publishes only source-qualified candidate evidence; it cannot
publish npm or the public version images.

The Basic application uses Distroless Debian 13 `base-nossl` with the upstream
Node 24 binary and its Debian native runtime libraries. Node provides HTTPS
through its bundled OpenSSL, and the vault uses Bun's TLS implementation.
Native additions that dynamically link system `libssl.so.3` or
`libcrypto.so.3` require a separately qualified image. Keep the Node and base
image pins aligned when updating Debian, and verify both runtime architectures.

The application and operator images ship Debian zlib
`1:1.3.dfsg+really1.3.2-4`, pinned by architecture and SHA-256 in
`Dockerfile`. This contains the upstream fix for
[CVE-2026-76844](https://security-tracker.debian.org/tracker/CVE-2026-76844) and
[CVE-2026-85091](https://security-tracker.debian.org/tracker/CVE-2026-85091).
The two packages in `scripts/docker/vendor/zlib/` come from the Debian snapshot
dated `20261026T022331Z`; the Docker build verifies both SHA-256 digests before
extracting the selected architecture. Keep the artifacts and checksums in sync.
Until the stable Debian feeds record this fix, `scripts/release/zlib.openvex.json`
records **fixed** status for only those two CVEs and that exact package version
on amd64/arm64. Older versions and other findings remain blocking. The scan
artifact retains the full vulnerability report (including modified findings),
the VEX document, and SBOM even if the gate fails. Remove the package overlay
and its VEX together once a refreshed base supplies a qualified fixed package.

Each architecture has a separate Trivy cache. For
[CVE-2026-146838](https://security-tracker.debian.org/tracker/CVE-2026-146838),
the [upstream fix](https://github.com/bminor/glibc/commit/622b721b2376ca512bcc4e671c26f1de9555d9a8)
changes the CP1255 and CP1258 locale definitions. The converter libraries alone
do not install these locales. If this is the sole high finding and no critical
finding exists, qualification checks every layer of the scanned Debian 13.8
image, verifying the index, architecture manifest, image ID and layer digests.
Any compiled locale, locale archive, affected charmap, localedef, missing
runtime marker or mismatched image ID blocks the assessment. Only libc6 `2.41-12+deb13u6` on the matching architecture is
eligible. Retain the initial report, `locale-inventory.txt`, generated
`or3-runtime.openvex.json` and second Trivy report together. The second scan
must verify the same image and return zero high and critical findings. Remove
this assessment when the pinned base includes the upstream fix.

The Distroless application runtime ships Debian 13's `libzstd1`
`1.5.7+dfsg-1+deb13u1` for amd64 and arm64. The packages in
`scripts/docker/vendor/libzstd/` match the signed Debian security package
index. The Docker build verifies both SHA-256 digests and copies the selected
package's library, license, and package inventory into the application image.
Remove this overlay once the pinned Distroless Node image supplies the fixed
package. [Debian security advisory](https://security-tracker.debian.org/tracker/DSA-6657-1)

The scan utility also has an opt-in `--qualification-out` for the unfinished
two-profile receipt path. It requires `--profile`, `--source-sha`, `--run-id`,
`--candidate-digest`, a matching digest-pinned candidate image and a supported
`--platform`. It writes a new receipt-compatible scan result only after its
scan gate passes. This local producer is not connected to candidate promotion;
the actual workflow, image-label verification and all other profile-specific
qualification remain required.

The candidate workflow's image-contract and arm64 runtime checks use shared
verifiers that can emit the corresponding profile-bound evidence. The
image-contract result also identifies the operator digest. The current
workflow runs those checks for the Basic profile only; emitting these files does
not enable two-profile promotion or establish a launch-profile qualification.

The manifest contract also starts the exact operator image as an unprivileged,
read-only container and installs the latest published Cloud CLI in its bounded
tmpfs. This keeps the operator's pinned npm bootstrap on the pre-tag path;
dashboard package-install failures must not first appear after publication.

The application build uses a registry-backed BuildKit cache at
`ghcr.io/saluana/or3-chat:buildcache-cloud`. Only the manually dispatched
candidate workflow has permission to update it. The cache is not release
evidence and cannot replace the digest-qualified candidate image.

When the default profile changed, verify the exact build-time provider versions
in `packages/create-or3-chat/first-party-versions.json` are already available
on npm:

```bash
npm view or3-provider-basic-auth@0.0.25 version
npm view or3-provider-sqlite@0.0.43 version
npm view or3-provider-fs@0.0.22 version
```

Run the relevant provider qualification in its own repository before tagging.
Manual runs qualify the selected revision. Push the matching `v<version>` tag
to publish the provider tarball. The OpenClaw bridge uses `openclaw-v<version>`.
The VPS operator never installs those packages; they are compiled into the
image during this release.

For changes to Basic Auth invite-only onboarding, run both viewports against
the exact published provider version selected by the host. Each run uses a
fresh database. The four journeys make 12 registration requests, exceeding
the provider's limit of 10 per minute if they share one loopback address.

```bash
for viewport in desktop mobile; do
  OR3_LOCAL_PROVIDERS=false bun run test:e2e:sign-in-gate -- \
    --grep "$viewport .*completes invite-only sign-up" \
    --trace=on --output "test-results/invite-$viewport" || exit 1
done
```

This checks registration from an Admin invite link, then verifies the
invited workspace, role and session after reload. Keep the traces, screenshots
and signup receipts with the candidate evidence. A host-cookie test or rebuilt
unpublished provider output cannot replace this check.

## Release

After qualification succeeds, confirm its commit is in the history of
`or3-cloud` or the protected release branch used for that run. Push the
matching tag at that exact commit while the candidate's Actions artifact is
available. The candidate workflow retains it for 30 days.

```bash
git tag v<version>
git push origin v<version>
```

The `Release OR3 Cloud` workflow then:

1. downloads the receipt and tarball from the successful candidate workflow for
   the tagged commit and verifies the receipt's workflow run ID, version and source SHA.
2. re-hashes the tarball, resolves the candidate digest, and verifies the image
   revision/version labels;
3. promotes the exact qualified application and dashboard-operator manifest
   digests to `ghcr.io/saluana/or3-chat:<version>` and
   `ghcr.io/saluana/or3-chat:<version>-operator` without rebuilding;
4. publishes the exact qualified tarball as `@or3/cloud@<version>` in an
   isolated trusted-publishing job; and
5. retries exact npm and `npx` verification until registry propagation ends;
   and
6. runs dashboard update, rollback, interruption, and persistence checks in a
   clearly labeled post-publication job with per-stage timing.

The workflow's application and operator image digests are deployment identity
inputs. Copy both into the release notes with the supported profile and any
migration/rollback warnings.

## Selecting and retaining deeper checks

Deeper checks reuse the existing named suites and jobs; do not add a new
workflow, job, schedule, required status context, image build, or cross-workflow
gate. Choose by what changed in the base-to-target diff:

| Change | Existing suite to run |
| --- | --- |
| Backup inventory/retention, managed state, schema or migration | **Extended validation → Complete Cloud deployment lifecycle**, plus the relevant historical/interruption cases |
| Operator protocol, dashboard compatibility, app/CLI transition | **Extended validation** contract tests and the deployment lifecycle's operator cases |
| Browser-facing Caddy/CSP, authentication, or OpenRouter connection flow | **Extended validation** browser/connection cases (or the same `scripts/release/smoke-browser.mjs` harness locally) |

Bind each result to the exact source SHA and image/tarball digests through the
existing run links and the candidate receipt; an unlinked or stale result is not
evidence. Unrelated releases do not repeat the full added matrix, and existing
schedules are not expanded. A missing comparison baseline is treated as a
relevant change. The default candidate lane keeps essential regressions only;
deeper history and browser combinations stay in Extended validation so a CLI
fix is not gated on browser coverage it cannot affect.

## Component release notes and publication receipt

Release notes use a short component-change table so an operator can tell what
actually changed:

| Component | Changed? | Notes |
| --- | --- | --- |
| `@or3/cloud` CLI | yes/no | commands, state format, recovery |
| application image | yes/no | runtime behavior |
| generated assets (Compose/Caddy/operator) | yes/no | copied on update |
| dependencies / image rebuild | yes/no | first-party versions |

Include fixed-issue references validated against the diff, and an explicit
no-change statement for unchanged components. An image-only rebuild is not a
CLI bug fix.

Record publication evidence separately from deployment/acceptance:

- candidate qualification (workflow run + receipt),
- tag workflow status,
- npm exact version + integrity/shasum + clean-cache `npx`,
- both public GHCR multi-architecture digests,
- post-publication verification result,
- production deployment result and owner acceptance (pending until a real
  OpenRouter connection and persistence checks pass).

A published artifact does not imply a deployed application. Keep a rollback ID
and the previous deployment until acceptance passes.

## Failure handling

If a candidate verifier fails after the image-build job succeeded, use
GitHub's **Re-run failed jobs** action. The successful build and package jobs
are retained, so the failed stage reuses the same immutable digests instead of
rebuilding. If the source must change, bump the version before qualifying again
because candidate identities are single-use. Do not tag a failed candidate.
If promotion succeeds but npm has a transient failure, rerun
the tag workflow unchanged: it may continue only when both public image digests
and the npm tarball integrity exactly match the receipt. If npm accepted the
package but reads return 404/ETARGET, wait for propagation; do not republish,
change source, or reuse the version.

Promotion checks both stable image tags before writing either one. A matching
digest can be reused. GitHub Container Registry must confirm a tag's manifest
is missing before the workflow creates it. Failed reads or conflicting digests
stop promotion.

The public images and npm package are complete when **Publish exact npm package**
succeeds. A later **Post-publication dashboard lifecycle verification** failure
means the artifacts were published but deployment verification failed; fix it
with a new patch release rather than attempting to overwrite the published
version.

If a release needs a correction after publication, bump the version. The old
image and package remain available for rollback and support.

### Restoring CI capacity without bypasses

Qualification needs working GitHub Actions capacity owned by the account
administrator. When it is exhausted or misconfigured:

1. Run `bun run release:prepare -- --version <version> --repository` to see the
   blocked stage; the readiness result names what could not be verified.
2. Restore capacity or workflow setup through the normal GitHub path
   (account billing/actions limits, re-enabling a disabled workflow, or
   confirming required permissions). These are administrator-owned actions the
   CLI cannot change for you.
3. Re-run the failed stage on the unchanged candidate so it reuses the same
   immutable digests. Only a source change requires a new version.

Do not bypass qualification with a manual `npm publish`, an unpinned
installation, a self-hosted production runner, or a moved/immutable tag. If the
tag workflow cannot run, the release waits; the local readiness report and
results are retained meanwhile.

## Deprecating the old creator

After the first Cloud release passes a clean local smoke and a controlled VPS
adoption, mark `create-or3-chat` deprecated on npm with a message directing
users to `npx @or3/cloud init`. Do not publish another normal creator release
or describe adoption as an in-place source upgrade. The one-time registry
operation is:

```bash
npm deprecate 'create-or3-chat@<0.1.12' 'Use npx @or3/cloud init; the creator is retained only for source-development history.'
```

## Release checklist

- Candidate source validation runs `release:prepare -- --version <version> --registry` once in a clean worktree.
- The candidate workflow succeeds before the release tag exists.
- The successful qualification run retains its candidate artifact. Its receipt
  records that run's ID and the tag's source SHA and version.
- `npm pack --dry-run` contains only the Cloud CLI and deployment assets.
- The exact default provider versions exist on npm.
- Recent scheduled **Extended validation** results are healthy; use an on-demand
  suite when a change affects a deep-only surface.
- Both public GHCR images pull from a clean machine.
- Basic Auth login, deep health, conversation persistence, and file persistence
  pass after container restart.
- Backup archive checksum/list validation passes.
- A deliberately failed candidate health check with proven health-only admission restores the previous exact version/data
  snapshot.
- The exact npm version and `npx @or3/cloud@<version> --help` resolve after
  propagation.
- Release notes include both image digests and the rollback warning.

First-incarnation rollback qualification must pass against published 0.1.116,
its exact digest and complete 032 schema. The existing candidate lifecycle job
checks the old mutation-intent fence, kills the exact validation-only candidate,
requires automatic authenticated source recovery, tests explicit exposed
recovery and rollback, then records distinct pre-rollback/re-upgrade tokens and
a managed restart. Missing qualification capability is release-blocking.
The exact published SQLite 0.0.43 Basic profile advertises testable runtime
capabilities so this workflow can exercise them; its metadata alone does not
qualify a release. Mandatory native image and browser proofs must all pass
before promotion. SQLite 0.0.30 continues to refuse incarnation replacement.
A failure after admission may open requires a current-data
safety snapshot and explicit destructive recovery; quiet logs/unchanged counters
never waive consent. Record source/candidate/provider SHAs and exact registry
integrities, image/operator digests/platforms, tarball hash, DB/sidecar/asset/file
hashes, admission transitions, pins and browser evidence in the release receipt.
The host pins published SQLite 0.0.43. Profile generation verifies its exact
pinned version and complete installed migration list before advertising this contract.
