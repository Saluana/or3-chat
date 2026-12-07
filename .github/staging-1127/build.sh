#!/usr/bin/env bash
set -euo pipefail
umask 077
git merge-base --is-ancestor "$APP_SHA" HEAD
test -z "$(git diff --name-only "$APP_SHA" HEAD -- . ':!.github/staging-1127/**' ':!.github/workflows/staging-candidate-1127.yml')"
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
ctx="$root/context"
mkdir "$ctx" "$DATA"
# Preserve Git's tracked 0644/0755 modes; a private outer umask must
# not make files copied into the non-root runtime image owner-only.
git archive "$APP_SHA" | tar -xpf - -C "$ctx"
git merge-base --is-ancestor "$SECURITY_SHA" "$APP_SHA"
git init -q "$root/provider"
git -C "$root/provider" remote add origin https://github.com/Saluana/or3-provider-clerk.git
git -C "$root/provider" fetch --quiet --no-tags --depth=1 origin "$CLERK_SHA"
git -C "$root/provider" checkout --quiet --detach FETCH_HEAD
test "$(git -C "$root/provider" rev-parse HEAD)" = "$CLERK_SHA"
(
  cd "$root/provider"
  bun install --frozen-lockfile --ignore-scripts
  bun run type-check:standalone
  bun run build
  npm pack --ignore-scripts --pack-destination "$root"
)
cp "$root/or3-provider-clerk-0.0.12.tgz" "$ctx/provider-candidate.tgz"
tar -xOzf "$ctx/provider-candidate.tgz" package/dist/runtime/plugins/session-logout-bridge.client.js | grep -F 'autoLoad: false' >/dev/null
tar -xOzf "$ctx/provider-candidate.tgz" package/dist/runtime/plugins/session-logout-bridge.client.js | grep -F 'sessionId === observedSessionId' >/dev/null
clerk_digest=$(sha256sum "$ctx/provider-candidate.tgz" | cut -d' ' -f1)
# Build the exact tested provider patch against the locked SQLite release.
sqlite_base=5ac246c31c1841248903ed412a2066601e56d2c3
sqlite_patch="$PWD/.github/staging-1127/sqlite-wake.patch"
sqlite_patch_digest=$(sha256sum "$sqlite_patch" | cut -d' ' -f1)
git init -q "$root/sqlite"
git -C "$root/sqlite" remote add origin https://github.com/Saluana/or3-provider-sqlite.git
git -C "$root/sqlite" fetch --quiet --no-tags --depth=1 origin "$sqlite_base"
git -C "$root/sqlite" checkout --quiet --detach FETCH_HEAD
test "$(git -C "$root/sqlite" rev-parse HEAD)" = "$sqlite_base"
git -C "$root/sqlite" apply --check "$sqlite_patch"
git -C "$root/sqlite" apply "$sqlite_patch"
(
  cd "$root/sqlite"
  bun install --frozen-lockfile --ignore-scripts
  bun run type-check:standalone
  bun run build
  npm pack --ignore-scripts --pack-destination "$root"
)
install -m 0644 "$root/or3-provider-sqlite-0.0.34.tgz" "$ctx/sqlite-candidate.tgz"
sqlite_digest=$(sha256sum "$ctx/sqlite-candidate.tgz" | cut -d' ' -f1)
python3 - "$ctx" "$clerk_digest" "$sqlite_digest" <<'PY'
from pathlib import Path
import sys
ctx, clerk, sqlite = sys.argv[1:]
docker = Path(ctx) / 'Dockerfile'
s = docker.read_text()
assert '# Node supplies its own TLS.' in s, 'release runtime hardening missing'
point = 'RUN node scripts/docker/prepare-backup-inspection.mjs'
assert s.count(point) == 1
provider = (
    f"RUN echo '{clerk}  provider-candidate.tgz' | sha256sum -c - && "
    "mkdir /tmp/provider-candidate && tar --no-same-owner -xzf provider-candidate.tgz -C /tmp/provider-candidate && "
    "node -e 'const a=require(\"./node_modules/or3-provider-clerk/package.json\"),b=require(\"/tmp/provider-candidate/package/package.json\"); "
    "for (const k of [\"name\",\"version\",\"dependencies\",\"peerDependencies\"]) if (JSON.stringify(a[k])!==JSON.stringify(b[k])) throw new Error(\"provider dependency differs: \"+k)' && "
    "test -d /tmp/provider-candidate/package/dist && rm -rf node_modules/or3-provider-clerk/dist && "
    "cp -R /tmp/provider-candidate/package/dist node_modules/or3-provider-clerk/dist\n"
)
sqlite_provider = (
    f"RUN echo '{sqlite}  sqlite-candidate.tgz' | sha256sum -c - && "
    "mkdir /tmp/sqlite-candidate && tar --no-same-owner -xzf sqlite-candidate.tgz -C /tmp/sqlite-candidate && "
    "node -e 'const a=require(\"./node_modules/or3-provider-sqlite/package.json\"),b=require(\"/tmp/sqlite-candidate/package/package.json\"); "
    "for (const k of [\"name\",\"version\",\"dependencies\",\"peerDependencies\"]) if (JSON.stringify(a[k])!==JSON.stringify(b[k])) throw new Error(\"sqlite dependency differs: \"+k)' && "
    "test -d /tmp/sqlite-candidate/package/dist && rm -rf node_modules/or3-provider-sqlite/dist && "
    "cp -R /tmp/sqlite-candidate/package/dist node_modules/or3-provider-sqlite/dist\n"
)
s = s.replace(point, provider + sqlite_provider + point)
copy = 'COPY . .\n'
assert s.count(copy) == 1
s = s.replace(copy, copy + 'RUN npm install --prefix packages/hosted-billing --ignore-scripts --package-lock=false --no-audit --no-fund\n')
arg = 'ARG SSR_AUTH_ENABLED=false\n'
assert s.count(arg) == 1
s = s.replace(arg, 'ENV OR3_HOSTED_BILLING_ENABLED=true OR3_WORKFLOWS_ENABLED=false OR3_WORKFLOWS_EDITOR=false OR3_WORKFLOWS_SLASH_COMMANDS=false OR3_WORKFLOWS_EXECUTION=false OR3_SITE_NAME="OR3 Staging" OR3_DISABLED_THEMES=cyberpunk\n' + arg)
docker.write_text(s)
PY
docker buildx build --platform linux/amd64 --load --target runtime --tag "$IMAGE_TAG" \
  --label "org.opencontainers.image.revision=$APP_SHA" --label "org.opencontainers.image.version=final-${APP_SHA:0:12}-clerk" \
  --label "or3.staging.clerk-revision=$CLERK_SHA" --label "or3.staging.clerk-tarball-sha256=$clerk_digest" \
  --label "or3.staging.sqlite-revision=$sqlite_base" --label "or3.staging.sqlite-patch-sha256=$sqlite_patch_digest" \
  --label "or3.staging.sqlite-tarball-sha256=$sqlite_digest" \
  --label "or3.staging.runtime-security-overlay-revision=$SECURITY_SHA" \
  --build-arg OR3_DOCKER_PROFILE=clerk-sqlite-s3 \
  --build-arg SSR_AUTH_ENABLED=true --build-arg AUTH_PROVIDER=clerk \
  --build-arg OR3_GUEST_ACCESS_ENABLED=false --build-arg OR3_AUTH_REGISTRATION_MODE=invite_only \
  --build-arg OR3_AUTH_AUTO_PROVISION=false --build-arg OR3_SYNC_ENABLED=true --build-arg OR3_SYNC_PROVIDER=sqlite \
  --build-arg OR3_ERROR_DIAGNOSTICS_ENABLED=true --build-arg OR3_STORAGE_ENABLED=true --build-arg NUXT_PUBLIC_STORAGE_PROVIDER=s3 "$ctx"
test "$(docker inspect --type image --format '{{.Os}}/{{.Architecture}}' "$IMAGE_TAG")" = linux/amd64
docker run --rm --network none --entrypoint /nodejs/bin/node "$IMAGE_TAG" -e '
  const fs = require("node:fs");
  if (!process.getuid()) throw new Error("Runtime must be non-root");
  for (const file of [
    "/app/shared/config/operator-config.mjs",
    "/app/.output/server/index.mjs",
  ]) fs.accessSync(file, fs.constants.R_OK);
  console.log("Non-root runtime can read its packaged startup files");
  const proof = fs.readFileSync("/var/lib/dpkg/status.d/libzstd1", "utf8");
  if (!proof.includes("Version: 1.5.7+dfsg-1+deb13u1")) process.exit(1);
  const assets = "/app/.output/public/_nuxt";
  const found = fs.readdirSync(assets).filter(n => n.endsWith(".js")).some(n =>
    fs.readFileSync(assets+"/"+n, "utf8").includes("[clerk-session-bridge] Could not refresh workspace session"));
  if (!found) throw new Error("Clerk #6 marker missing from shipped browser assets");
  const server = "/app/.output/server";
  const watcher = (dir) => fs.readdirSync(dir, {withFileTypes:true}).some(entry => {
    const file = dir + "/" + entry.name;
    return entry.isDirectory() ? watcher(file) :
      /\.(?:mjs|js|cjs)$/.test(file) && fs.readFileSync(file, "utf8").includes("OR3_SQLITE_WAKE_RESEARCH");
  });
  if (!watcher(server)) throw new Error("SQLite wake flag missing from shipped runtime");

'
image_id=$(docker inspect --type image --format '{{.Id}}' "$IMAGE_TAG")
docker save "$IMAGE_TAG" -o "$root/candidate.tar"
if ! trivy image --input "$root/candidate.tar" --scanners vuln --severity HIGH,CRITICAL --exit-code 1 --timeout 10m --format json --output "$root/scan.json"; then
  if [ -s "$root/scan.json" ]; then
    jq -r '.Results[]? | .Target as $target | .Vulnerabilities[]? | [$target, .VulnerabilityID, .Severity, .PkgName, .InstalledVersion, (.FixedVersion // "")] | @tsv' "$root/scan.json"
  fi
  exit 1
fi
archive_sha=$(sha256sum "$root/candidate.tar" | cut -d' ' -f1)
gzip -1c "$root/candidate.tar" | openssl cms -encrypt -binary -stream -outform DER -aes-256-gcm \
  -out "$DATA/staging-candidate.cms" .github/staging-1127/recipient.pem
encrypted_sha=$(sha256sum "$DATA/staging-candidate.cms" | cut -d' ' -f1)
test -s "$DATA/staging-candidate.cms"
jq -n --arg app "$APP_SHA" --arg clerk "$CLERK_SHA" --arg clerk_digest "$clerk_digest" \
  --arg sqlite "$sqlite_base" --arg sqlite_patch "$sqlite_patch_digest" --arg sqlite_digest "$sqlite_digest" \
  --arg security "$SECURITY_SHA" --arg image "$image_id" --arg tag "$IMAGE_TAG" --arg archive "$archive_sha" \
  --arg encrypted "$encrypted_sha" --arg run "$GITHUB_RUN_ID" \
  '{app_source:$app,clerk_source:$clerk,clerk_tarball_sha256:$clerk_digest,sqlite_source:$sqlite,sqlite_patch_sha256:$sqlite_patch,sqlite_tarball_sha256:$sqlite_digest,runtime_security_overlay:$security,
    image_id:$image,image_tag:$tag,platform:"linux/amd64",archive_sha256:$archive,encrypted_sha256:$encrypted,
    github_run:$run,scan:"Trivy v0.70.0: zero HIGH/CRITICAL; no suppression",runtime_nonroot_files_verified:true,clerk_browser_marker_verified:true,
    runtime_libzstd_inventory:"1.5.7+dfsg-1+deb13u1",runtime_credentials:"none",published:false}' >"$DATA/receipt.json"
cat "$DATA/receipt.json"
