# Hosted UI releases for or3.chat

**Activation requires a separately authorized, qualified deployment.** These tools
target the custom GCP stack. Managed Cloud releases continue to use the published
CLI. No command here publishes npm packages or pushes Git refs.

## Qualify Shop changes

Run `bun run test:e2e:shop:install` with the locked application and hosted billing dependencies and Playwright Chromium installed. The Cloud candidate workflow also runs this check. It uses separate disposable sites for the normal and batch journeys. Verify that the browser can resume an interrupted installation, only failed items retry, and the resulting listings appear in the member catalog without activating a workspace. Evidence is in `output/shop-admin/test-results`.

For a split admin origin, verify the console serves `/_plugins/host-vue.mjs`, `/_plugins/host-sdk.mjs` and `/_plugins/host-render-proof.mjs` as JavaScript. Confirm the admin browser can verify the trusted runtime and that **View in Shop** opens the public origin. Local tests cannot verify the production proxy.

## After activation

Use Node 24, Python 3, the pinned Bun version, Docker Buildx and the trusted SSH alias
`or3-gcp`. Install the locked dependencies in this checkout with
`bun install --frozen-lockfile` and `bun install --cwd packages/hosted-billing --frozen-lockfile`.
Review and push your UI commit on `production`. Keep one clean checkout for releases.

| Command | Result |
| --- | --- |
| `bun run deploy:status` | Check the running app and show the current and previous commit and image IDs |
| `bun run deploy:ui --dry-run` | Compare with the verified running revision over SSH |
| `bun run deploy:ui --dry-run --base <current-full-SHA>` | Check the diff locally without contacting the VM |
| `bun run deploy:ui --apply` | Recheck the actual deployed base, qualify the change, build, transfer and replace the app |
| `bun run deploy:rollback` | Immediately restore the previous verified app image and check it |

Only styles, fonts and raster images in app/assets and app/theme qualify by
default. The tool checks the net diff from the deployed commit to the pushed
tip of production. It rejects unknown ancestors, symlinks, executable files,
shared theme runtime and test paths. Both sides of a rename must qualify.

Vue changes in app/components, app/pages and app/layouts need an explicit
review of the complete diff, including deleted files. If the change is purely
visual, copy the full HEAD SHA printed by the dry run. Append
`--reviewed-vue <full-head-sha>` to the dry run and apply commands. This is
an operator attestation for that commit. It cannot override any blocked path.
Use full qualification for behavior, auth, permissions, billing, sync, routing
or persistence changes. The script cannot infer behavior from file names.

The local checks run ESLint on changed Vue files, application type checking and
changed Vitest suites excluding live tests. A purely visual change can have no
related tests. Check the affected screen yourself. The build uses a Git archive,
the shared hosted profile and BuildKit's local cache. It reuses a previously
built commit tag after checking platform and revision, so use a trusted builder.
The transfer skips matching remote images and otherwise streams the entire
compressed image by ID over SSH. There is no public registry.

## One-time activation during a maintenance window

1. Start a fresh production branch from the merged, reviewed or3-cloud
   commit. Leave any older local production checkout archived separately.
   Compare the running revision and both hosted patches with this tree.
   The Clerk portal CSS is in source. The build applies billing.patch to
   a temporary Git archive only. Preserve the current stack, units and image.
   Verify a fresh off-host backup and the recovery procedure. Install curl
   and Python 3 on the VM if missing. Before changing the running app use
   `sudo python3 -B rollout.py check-live sha256:<current-image-id-hex>`
   from a reviewed copy on the VM. Stop if either origin fails.
2. Fully qualify the initial commit including the deployment tooling and
   plugin. Build the exact clean commit with `bun run deploy:build` and verify
   the tagged AMD64 image with disposable credentials and data. The build
   profile keeps the baked invite policy. The existing console remains in
   control of live registration. Never copy real credentials into the build.
3. Review scripts/hosted/startup.patch against copies of the current stack.
   Install the patched or3-private.service in /etc/systemd/system and patched
   edge.yaml and nginx.conf in /srv/or3. Keep the console overlay. Provision
   /var/cache/or3-ui/_nuxt as root-owned directories traversable by nginx
   (0755). Install scripts/hosted/rollout.py as root-owned executable
   /usr/local/sbin/or3-ui and preserve a copy with recovery materials. Use
   existing authorized root access. The client uses noninteractive sudo and
   systemd-run. Do not grant broad sudo permissions to enable it.
4. Transfer the qualified image through the approved hosted deployment process.
   The app tag must be or3-production:ui- followed by the full commit SHA.
   Verify the loaded ID matches the build. Create /srv/or3/ui.yaml with the
   following exact structure and final newline, replacing the placeholder.

   ```yaml
   services:
     app:
       image: or3-production:ui-<full-sha>
   ```

5. Validate merged Compose config, nginx syntax and unit changes. Reload
   systemd and perform the planned full startup including the gate mount.
   Verify the vault still uses its original image. Validate public and private
   health, sign-in, sync, uploads, billing and persistence across restart.
   Initialize the first receipt on the VM with
   `sudo /usr/local/sbin/or3-ui adopt <full-sha> sha256:<image-id-hex>`.
   Adoption only verifies an already running image. Keep the original recovery
   plan until the first successful UI release creates a rollback target.

## Full app releases after activation

The effective app image comes from /srv/or3/ui.yaml. A change in compose.yaml
alone will be masked. Never run the old base-file-only deployment or restore
steps while this override is installed. All release procedures must use
`/run/lock/or3-release.lock`. The helper acquires it internally.

For a fully qualified app release that is backward compatible with the prior
data and configuration, build the reviewed production commit using
`bun run deploy:build`. Load its verified UI tag on the VM with the same
procedure as initial activation. Adoption and promotion require a verified
backup under 30 minutes old. Confirm the restore test passed.
Use `bun run deploy:status` to find the current image ID. Run this on the VM
with both complete image IDs (including the sha256 prefix) and the full SHA.

```sh
sudo systemd-run --wait --collect --unit=or3-ui-rollout /usr/local/sbin/or3-ui promote CURRENT_ID NEW_SHA NEW_ID
```

Promotion updates the persistent override, verifies both origins, and records
the prior image as the rollback target. Check status and the app after a
controlled restart. Update the private release inventory. No second adoption
is needed. A migration, provider change with incompatible data, or change to
the stack itself requires a separate maintenance plan with tested data recovery.
Keep this helper disabled for that work until the override, receipt and rollback
compatibility are reconciled.

## Recovery and limits

Forward deployment shares the backup lock and checks the backup tool's verified
off-host success marker and receipt (2 hours for hourly, 27 for daily).
The VM compares the expected image under a separate deployment lock. Only
the app is recreated with --no-deps. Expect a short interruption. nginx can
serve previous top-level chunks for 24 hours and shows a retry page for
gateway failures. If a lazy import fails and a newer build is available, Chat offers Reload.
The user can save their draft before reloading.
Open streams can disconnect and unsaved input may be lost.

The VM checks the old app before switching. It checks the new image,
deep health, both welcome pages, build IDs, asset paths and the module entry
script's MIME type and SHA-256 against the running container. A failed switch
triggers restoration of the prior image. Manual rollback only targets the
recorded previous image. It checks both IDs, disk mount and locks, and skips
backup freshness and archiving so a stale backup or full cache cannot block
emergency restoration. Open tabs from the reverted release may need a refresh.
If only the public check fails during restoration the helper keeps the locally
verified app running. A `private-only` history entry means public access still
needs investigation. Run `sudo /usr/local/sbin/or3-ui preflight` to recheck.
Inspect `journalctl -u or3-ui-rollout` and
/srv/or3/ui-history.jsonl after any failed or disconnected run. If
ui-pending.json remains, confirm the job has stopped, inspect both images and
run `sudo /usr/local/sbin/or3-ui recover` on the VM to retry restoration.
Never clear pending state by hand. Image rollback does not restore data.
Only older recorded UI deployment tags are cleaned up. Current, previous,
vault and the three most recent successful deployment tags are protected.
Monitor disk space for failed uploads and unrelated images.

## Local verification

```sh
node --test scripts/__tests__/deploy-ui.test.mjs
bun run vitest run app/plugins/__tests__/chunk-recovery.test.ts
python3 -B scripts/hosted/test_rollout.py
python3 -B scripts/hosted/smoke.py /path/to/saved/production-config
```

The Docker test patches temporary copies of the three saved config files and
uses disposable Node servers, a simulated vault and a real nginx container on
an internal network. It exercises replacement, stale assets across a full
promotion and recreation, rollback and forced health failure. It does not
access production, execute systemd, test SSH transport or validate real accounts.
