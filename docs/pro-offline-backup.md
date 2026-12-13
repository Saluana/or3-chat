# Back up and check a Pro package offline

Use a prepared copy of the same Chat checkout with its dependencies and Node 24.22.1. Each verified Pro ZIP download during review or installation saves a private copy under `$OR3_EXTENSIONS_ROOT/.pro-evidence/<acquisitionId>` (default root `./extensions`). Allow space for each distinct acquisition and one temporary copy during writes. A saved download can precede approval. For an older installation with missing evidence, reconnect to the same site, open **Included versions → Previously saved** and review the exact version again.

## Prepare the backup

1. Record the Chat version, site ID, acquisition ID, release ID, plugin version and digest in your protected inventory. Identify the matching receipt in `evidence.json` and cross-check against your site and saved release. Keep the expected IDs independently of the export.
2. Preserve the trusted HTTPS registry origin and trusted release public keys from the server configuration. While connected, save the public receipt key list from the same trusted registry in a separate protected trust directory. Refresh the complete list when key status changes. Keep retired and compromised entries. A compromise invalidates the same public key under every ID, including replacement signers. Never take verification keys from a package.
3. Pause writes and package operations. Take a consistent encrypted snapshot of the entire persistent extensions volume (including hidden files), admin data directory (including Shop), provider databases, workspace data and file storage. Use provider-native backup tools. Save host configuration, instance ID and credentials separately in encrypted storage. Keep a known-good pre-upgrade snapshot.
4. Copy only the following two files to a new private package directory on backup storage. The ZIP includes the manifest. The release signature binds its digest. Keep private packages access-controlled.

Set `TRUST` to the protected directory, `EXPORT` to a new directory, and `SITE`, `ACQUISITION` and `RELEASE` to the expected IDs. Run from the Chat root with `OR3_MARKETPLACE_REGISTRY_ORIGIN` and `OR3_MARKETPLACE_RELEASE_KEYS` exported from trusted configuration. The curl step is only for initial connected preparation.

```sh
set -eu
umask 077
curl -qfsS --proto '=https' "$OR3_MARKETPLACE_REGISTRY_ORIGIN/api/v1/catalog/trust/receipt-keys" \
  -o "$TRUST/receipt-keys.json.new"
mv "$TRUST/receipt-keys.json.new" "$TRUST/receipt-keys.json"
ROOT=${OR3_EXTENSIONS_ROOT:-"$PWD/extensions"}
SOURCE="$ROOT/.pro-evidence/$ACQUISITION"
mkdir "$EXPORT"
cp "$SOURCE/package.zip" "$SOURCE/evidence.json" "$EXPORT/"
TSX_TSCONFIG_PATH=tsconfig.eslint.json node --import tsx scripts/cli/verify-pro-backup.ts \
  "$EXPORT" "$TRUST/receipt-keys.json" "$SITE" "$ACQUISITION" "$RELEASE" "$ROOT"
```

The last argument checks the local Pro approval, current installed pointer and immutable package tree. Omit it only for a standalone archive check, such as a reviewed but uninstalled release. Record the successful JSON result. Any nonzero exit means stop and resolve the mismatch.

## Rehearse recovery

Restore the matching site snapshot to an isolated host with Chat stopped. Restore the original configuration and encrypted secrets through your normal secret manager. Keep outbound connections disabled. Load the saved trust settings and inventory, set `ROOT` to the restored extensions volume and rerun the final command against the exported files. Check for `installedChecked: true` and compare the version and digests with your inventory. Test a damaged copy of the ZIP separately and confirm verification fails.

Start the matching Chat version in isolation. Check the approved version, Shop listing, workspace permissions and a known data record and attachment. Offline verification establishes historical identity only. It cannot learn about newer revocations, check current compatibility or authorize an install. If the newer host is incompatible or untested, stay on the tested Chat version with its matching data snapshot or review a compatible release. Never overwrite newer data or edit package pointers to force a restore.

Without a complete site snapshot, reconnect to the existing site and use **Previously saved** for normal review, approval and installation subject to current safety checks. The package export alone cannot restore site data or grant access.

## Disposable compiled rehearsal

From the Chat checkout with Node 24.22.1 first on PATH, run `bun run test:e2e:pro`. The runner uses a loopback HTTPS registry, Basic Auth, SQLite and local files. Allow the runner to finish both Playwright invocations. Each uses one worker.

- The owner pairs after three simulated years without coverage. Keyboard checks cover pairing, the renewal link, excluded publications, included and saved versions, approval and a failed upgrade report for Chat 0.4.0. The fixture signs the packages locally. Its compatibility data is synthetic.
- During a registry outage, two members each open 50 distinct tool tabs, save text and check that the input survives rendering. The test compares request counters before and after and checks member access restrictions.
- After stopping Chat, the runner moves the original volumes aside. It verifies the two exports against independent receipt keys and the copied evidence, rejects a cross-paired ZIP and checks the rolled-back installation. A separate process on another port uses the same compiled build and restored volumes. A fresh login must recover the workspace ID and open the listed tool without another Get or Marketplace request.

Inspect `output/shop-pro/test-results` for the 360 and 1440 pixel PNGs, `registry-counts.json` and `verified-backups.json`. The second run writes to `output/shop-pro/test-results-rebuild`. Keep traces private. The fixture saves text in memory, so the persistent record checked here is the workspace and its installed tool access. Rehearse document and attachment recovery separately with a representative site snapshot.

### Writing desk walkthrough

Run `bun run test:e2e:pro --writing-desk` separately with the same prerequisites. This runs the [Writing desk guide](../public/_documentation/plugins/pro.md#writing-desk) on one compiled site. The SDK packages and verifies the two local official plugin sources as development snapshots. A disposable HTTPS registry signs them for the test site only. The test exercises separate owner approvals, free listings and a fresh site member in a new workspace. After installation the registry goes offline. The member adds both tools, previews the prompt, saves Clarity and creates a document from the offline outline. The browser and compiled server are restricted to local connections. Chat may check its local model catalog without credentials.

Inspect `output/writing-desk/test-results` for the two review screenshots, `installed.png`, `clarity.png`, `outline.png` and `document.png`. Keep the trace private. This exercise provides no public inventory, release qualification or compatibility attestation. Run the ordinary Pro rehearsal separately for the 100 launches and snapshot recovery.
