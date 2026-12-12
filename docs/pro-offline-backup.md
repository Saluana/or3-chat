# Back up and check a Pro package offline

Use a prepared copy of the same Chat checkout with its dependencies and Node 24.22.1. Each verified Pro ZIP download during review or installation saves a private copy under `$OR3_EXTENSIONS_ROOT/.pro-evidence/<acquisitionId>` (default root `./extensions`). Allow space for each distinct acquisition and one temporary copy during writes. A saved download can precede approval. For an older installation with missing evidence, reconnect to the same site, open **Included versions → Previously saved** and review the exact version again.

## Prepare the backup

1. Record the Chat version, site ID, acquisition ID, release ID, plugin version and digest in your protected inventory. Identify the matching receipt in `evidence.json` and cross-check against your site and saved release. Keep the expected IDs independently of the export.
2. Preserve the trusted HTTPS registry origin and trusted release public keys from the server configuration. While connected, save the public receipt key list from the same trusted registry in a separate protected trust directory. Refresh the list when key status changes. Never take verification keys from a package.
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
