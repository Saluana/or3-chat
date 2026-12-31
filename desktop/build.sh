#!/bin/bash
# Run from any directory on an Apple Silicon Mac. No global installs or real keys required.
set -euo pipefail
cd "$(dirname "$0")"
desktop=$PWD
root=$(dirname "$desktop")
[[ $(uname -sm) == 'Darwin arm64' ]] || { echo 'Use an Apple Silicon Mac.' >&2; exit 1; }
[[ $(node -p 'process.versions.node.split(".")[0]') == 24 ]] || { echo 'Use Node 24.' >&2; exit 1; }
export MACOSX_DEPLOYMENT_TARGET=14.0
export NUXT_TELEMETRY_DISABLED=1
export CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-$desktop/target}
export NODE_OPTIONS=${NODE_OPTIONS:---max-old-space-size=6144}
work=$(mktemp -d "${OR3_BUILD_TMP:-${TMPDIR:-/tmp}}/or3-build.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
app="$work/image/OR3.app"
resources="$app/Contents/Resources"
mkdir -p "$resources/bin" "$resources/openclaw-or3" "$app/Contents/MacOS" "$work/source" icons web
tauri="$root/node_modules/.bin/tauri"
features=()
profile=release
mode=${1:-build}
case "$mode" in
    check|--check)
        mode=check
        profile=debug
        features=(--debug --features shell-check)
        ;;
    build)
        if [[ -n ${OR3_UPDATE_URL:-} || -n ${OR3_UPDATE_PUBLIC_KEY:-} ]]; then
            [[ ${OR3_UPDATE_URL:-} == https://* && -n ${OR3_UPDATE_PUBLIC_KEY:-} ]] || exit 1
            features=(--features tauri-plugin-updater)
        fi
        ;;
    *) echo 'Usage: desktop/build.sh [check]' >&2; exit 1 ;;
esac

# Isolate Nuxt's types, generated files and output from any live dev server.
rsync -a --exclude=.git --exclude=.env\* --exclude=.codex --exclude=.agents --exclude=node_modules \
    --exclude=/desktop --exclude=.nuxt\* --exclude=.output --exclude=target --exclude=.test-\* --exclude=.runtime-\* \
    --exclude=/dist --exclude=/packages/agent-connector/dist "$root/" "$work/source/"
ln -s "$root/node_modules" "$work/source/node_modules"
(
    cd "$work/source"
    npm run generate:static
    cd packages/agent-connector
    npm run build
    npm run bundle -- "$resources/connector"
)
rsync -a --delete --exclude='*.br' --exclude='*.gz' "$work/source/.output/public/" web/
echo '<!DOCTYPE html><title>OR3</title>' > web/boot.html
# Save the static client above before the authenticated server replaces .output.
# The two builds have separate Nuxt directories and share no deployment secrets.
mkdir -p "$work/source/desktop"
cp local-server-entry.mjs "$work/source/desktop/"
(cd "$work/source" && node "$desktop/local-server-build.mjs" "$resources")
node icons.mjs
"$tauri" build --ci --no-bundle ${features[@]+"${features[@]}"} -- --locked
cp "$CARGO_TARGET_DIR/$profile/or3" "$app/Contents/MacOS/OR3"
cp Info.plist "$app/Contents/"
cp openclaw-runtime-lock.json "$resources/"
node openclaw-native.mjs "$resources"
version=$(awk -F'"' '/^version =/ {print $2; exit}' Cargo.toml)
plutil -replace CFBundleShortVersionString -string "$version" "$app/Contents/Info.plist"
plutil -replace CFBundleVersion -string "$version" "$app/Contents/Info.plist"
cp icons/layered/OR3.icns icons/layered/Assets.car icons/menubar-*.png "$resources/"
(
    cd "$root/packages/openclaw-or3"
    cp -R package.json openclaw.plugin.json index.js src LICENSE README.md "$resources/openclaw-or3/"
)
if [[ $mode == check ]]; then
    plutil -replace CFBundleIdentifier -string net.or3.check "$app/Contents/Info.plist"
    cp check.js check-link.js check-workspace.js "$resources/"
fi

# Pin both the exact Node release and the hash from its official checksum list.
(
    cd "$work"
    node=node-v24.24.0-darwin-arm64
    url=https://nodejs.org/dist/v24.24.0
    for file in SHASUMS256.txt "$node.tar.gz"; do
        curl --fail --silent --show-error --proto '=https' --retry 3 -O "$url/$file"
    done
    grep "  $node.tar.gz$" SHASUMS256.txt | grep '^a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14 ' | shasum -a 256 -c -
    tar xzf "$node.tar.gz"
    cp "$node/bin/node" "$resources/bin/"
    cp "$node/LICENSE" "$resources/Node-LICENSE"
    cp -R "$node/lib/node_modules/npm" "$resources/npm"
)

identity=${OR3_SIGN_IDENTITY:--}
timestamp=--timestamp=none
if [[ -z ${OR3_SIGN_IDENTITY:-} && $mode != check ]] && security find-identity -v -p codesigning | grep -q 'Apple Development:'; then
    identity="Apple Development"
fi
# Local signing lets hardened Node load iroh. Never sign a check with a distribution identity.
if [[ $mode == check && $identity != 'Apple Development' ]]; then identity=-; fi
if [[ $identity == 'Developer ID Application:'* ]]; then timestamp=--timestamp; fi
sign() { codesign --force --sign "$identity" "$timestamp" --options runtime "$@"; }
if [[ $identity == - ]]; then
    # Ad hoc binaries have no shared Team ID for library validation of native Node modules.
    codesign --force --sign - "$timestamp" --entitlements node.entitlements "$resources/bin/node"
else
    sign --entitlements node.entitlements "$resources/bin/node"
fi
native="$resources/connector/node_modules/@number0/iroh-darwin-arm64/iroh.darwin-arm64.node"
test -f "$native"
while IFS= read -r -d '' file; do sign "$file"; done < <(find "$resources" -type f -name '*.node' -print0)
sign --entitlements app.entitlements "$app"
codesign --verify --deep --strict "$app"
"$resources/bin/node" --version
"$resources/bin/node" "$resources/npm/bin/npm-cli.js" --version
(cd "$resources" && bin/node -e "require('./openclaw-native/fs-safe-native.node'); require('./openclaw-native/proc-safe-native.node')")
(cd "$resources/connector" && ../bin/node -e "require('@number0/iroh')")
(cd "$resources/local-server/server" && ../../bin/node -e "require('better-sqlite3')(':memory:').close()")
if [[ $mode == check ]]; then
    OR3_MAC_SERVER_RESOURCES="$resources" node --test test/local-server.test.mjs test/local-server-backup.test.mjs
    test -n "${OR3_CHECK_DEST:-}"
    test ! -e "$OR3_CHECK_DEST"
    ditto "$app" "$OR3_CHECK_DEST"
    exit
fi

notarize() {
    xcrun notarytool submit "$1" --keychain-profile "$OR3_NOTARY_PROFILE" --wait
    xcrun stapler staple "$2"
    xcrun stapler validate "$2"
}
if [[ -n ${OR3_NOTARY_PROFILE:-} ]]; then
    [[ $identity == 'Developer ID Application:'* ]] || exit 1
    ditto -c -k --keepParent "$app" "$work/OR3.zip"
    notarize "$work/OR3.zip" "$app"
fi
ln -s /Applications "$work/image/Applications"
hdiutil create -quiet -format UDZO -fs HFS+ -volname OR3 -srcfolder "$work/image" "$work/OR3.dmg"
if [[ $identity != - ]]; then codesign --sign "$identity" "$timestamp" "$work/OR3.dmg"; fi
if [[ -n ${OR3_NOTARY_PROFILE:-} ]]; then notarize "$work/OR3.dmg" "$work/OR3.dmg"; fi
hdiutil verify -quiet "$work/OR3.dmg"
# Somewhere else when the app in dist is open.
dest=${OR3_DEST:-dist}
mkdir -p "$dest"
if [[ -n ${OR3_UPDATE_PUBLIC_KEY:-} && -n ${TAURI_SIGNING_PRIVATE_KEY_PATH:-} ]]; then
    COPYFILE_DISABLE=1 tar -C "$work/image" -czf "$work/OR3.app.tar.gz" OR3.app
    "$tauri" signer sign --app-version "$version" "$work/OR3.app.tar.gz"
    mv "$work"/OR3.app.tar.gz* "$dest/"
fi
if [[ -e $dest/OR3.app ]]; then mv "$dest/OR3.app" "$work/previous.app"; fi
mv "$app" "$dest/OR3.app"
mv "$work/OR3.dmg" "$dest/"
echo "$(cd "$dest" && pwd)/OR3.app"
