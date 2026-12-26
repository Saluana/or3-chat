# syntax=docker/dockerfile:1.7
# Pinned multi-architecture OCI index (linux/amd64 + linux/arm64); update only
# through the release qualification flow after scanning the resulting image.
# The Cloud operator executes a small shell-tool contract against the managed
# /data volume for backup, restore, adoption, and free-space checks. This stage
# is a static multicall binary plus applet links; it performs no target-arch RUN
# and its static tools also support the target-architecture cleanup below.
FROM busybox:1.37.0-uclibc@sha256:8d7b1636e974e0adfd8d945955fca609304f0a56c18799dfd032d6e661382d84 AS runtime-tools

# Kept out of the app container at runtime. The dedicated dashboard-operator
# target below receives these client binaries together with the Docker socket;
# the web service never contains or mounts either one.
FROM docker:27.5.1-cli@sha256:851f91d241214e7c6db86513b270d58776379aacc5eb9c4a87e5b47115e3065c AS docker-client

# Debian's stable bases still contain the zlib write-error overflow. Install
# only the checksum-pinned Debian fix (CVE-2026-76844 / CVE-2026-85091), not a
# moving unstable distribution. Its libc requirements are <= both base images.
# The exact snapshot.debian.org packages are vendored so a cold build does not
# depend on the snapshot service; verify their checksums before extraction.
# Package extraction runs natively; the tiny cleanup uses the target BusyBox
# through BuildKit emulation when cross-building an image.
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS operator-base
FROM --platform=$BUILDPLATFORM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS patched-zlib
ARG TARGETARCH
COPY scripts/docker/vendor/zlib/ /zlib/
COPY --from=operator-base /var/lib/dpkg/status /zlib/operator-status
RUN echo '8506ce550a81ac14b047608e0df121037d9cbb10c3cc28446f68cf8c1d9d31ce  /zlib/amd64.deb' | sha256sum -c - && \
    echo 'aaf9e8cfc7d86771144c660d544806c886a5ae406f97bd50b62588a0718229ab  /zlib/arm64.deb' | sha256sum -c - && \
    test "$(dpkg-deb --field /zlib/$TARGETARCH.deb Architecture)" = "$TARGETARCH" && \
    dpkg-deb --extract /zlib/$TARGETARCH.deb /zlib/root && \
    dpkg-deb --control /zlib/$TARGETARCH.deb /zlib/control && \
    mkdir -p /zlib/distroless/var/lib/dpkg/status.d /zlib/operator/var/lib/dpkg/info && \
    cp /zlib/control/control /zlib/distroless/var/lib/dpkg/status.d/zlib1g && \
    cp /zlib/control/md5sums /zlib/distroless/var/lib/dpkg/status.d/zlib1g.md5sums && \
    for field in md5sums shlibs symbols triggers; do cp /zlib/control/$field /zlib/operator/var/lib/dpkg/info/zlib1g:$TARGETARCH.$field; done && \
    dpkg-deb --fsys-tarfile /zlib/$TARGETARCH.deb | tar -tf - | sed 's|^[.]/$|/.|;s|^[.]/|/|;s|/$||' > /zlib/operator/var/lib/dpkg/info/zlib1g:$TARGETARCH.list
RUN node --input-type=module -e 'import fs from "node:fs"; const blocks=fs.readFileSync("/zlib/operator-status","utf8").trim().split(/\n\n+/); const matches=blocks.filter(b=>b.startsWith("Package: zlib1g\n")); if(matches.length!==1)throw Error("Expected one installed zlib package"); const control=fs.readFileSync("/zlib/control/control","utf8").trim()+"\nStatus: install ok installed"; fs.writeFileSync("/zlib/operator/var/lib/dpkg/status",blocks.map(b=>b===matches[0]?control:b).join("\n\n")+"\n\n")'

# Keep the operator's package manager on the same tested release-toolchain
# version instead of inheriting whichever npm happens to ship in a refreshed
# Node base image. npm is architecture-independent, so prepare it once on the
# native BuildKit platform and copy it into each operator architecture.
FROM --platform=$BUILDPLATFORM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS operator-npm
RUN npm install --global npm@11.6.2

# This protocol runtime intentionally contains Node/npm plus the Docker client,
# but none of the OR3 application output or runtime data. It is published as a
# separately digest-pinned image and only the narrow operator service uses it.
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS dashboard-operator
RUN --mount=from=runtime-tools,source=/bin/busybox,target=/busybox ["/busybox", "rm", "-f", "/usr/lib/x86_64-linux-gnu/libz.so.1.2.13", "/usr/lib/x86_64-linux-gnu/libz.so.1.3.1", "/usr/lib/aarch64-linux-gnu/libz.so.1.2.13", "/usr/lib/aarch64-linux-gnu/libz.so.1.3.1"]
COPY --from=patched-zlib /zlib/root/ /
COPY --from=patched-zlib /zlib/operator/ /
# Both Node 24.24.0 architectures include the Bookworm glibc fix.
RUN for pkg in libc6 libc-bin; do \
      dpkg --compare-versions "$(dpkg-query -W -f='${Version}' "$pkg")" ge '2.36-9+deb12u15' || exit 1; \
    done
COPY --from=operator-npm /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
COPY --from=docker-client /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker-client /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
COPY --from=docker-client /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
WORKDIR /operator

# Normalize version-only release metadata in a throwaway stage. The resulting
# install manifests remain byte-identical when dependencies do not change, so
# BuildKit can reuse npm ci across Cloud patch releases while the application
# build below still receives the real release version from COPY . . .
FROM --platform=$BUILDPLATFORM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS dependency-manifests
WORKDIR /app
ARG OR3_DOCKER_PROFILE=basic-sqlite-fs
ENV OR3_DOCKER_PROFILE=$OR3_DOCKER_PROFILE
COPY package.json package-lock.json package-lock.clerk-sqlite-s3.overlay.json ./
COPY packages/create-or3-chat/first-party-versions.json ./packages/create-or3-chat/first-party-versions.json
COPY scripts/docker/prepare-manifest.mjs scripts/docker/profile-lock.mjs ./scripts/docker/
COPY scripts/release/check-lock-drift.mjs ./scripts/release/check-lock-drift.mjs
RUN node scripts/docker/prepare-manifest.mjs package.json && \
    node scripts/release/check-lock-drift.mjs --emit-lock > /tmp/qualified-package-lock.json && \
    mv /tmp/qualified-package-lock.json package-lock.json && \
    npm pkg set version=0.0.0-docker-dependencies && \
    node -e 'const fs=require("node:fs");const p="package-lock.json";const lock=JSON.parse(fs.readFileSync(p,"utf8"));lock.version="0.0.0-docker-dependencies";lock.packages[""].version=lock.version;fs.writeFileSync(p,JSON.stringify(lock,null,2)+"\n")'

# The Nuxt output is architecture-neutral and better-sqlite3 ships both Linux
# runtime bindings in its package. Build it once on the native CI platform;
# only the runtime and static operator tools vary across output architectures.
FROM --platform=$BUILDPLATFORM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS build
WORKDIR /app
ARG OR3_DOCKER_PROFILE=basic-sqlite-fs
ENV OR3_DOCKER_PROFILE=$OR3_DOCKER_PROFILE \
    NODE_ENV=development \
    NODE_OPTIONS=--max-old-space-size=4096 \
    NPM_CONFIG_FETCH_RETRIES=5 \
    NPM_CONFIG_FETCH_RETRY_MINTIMEOUT=20000 \
    NPM_CONFIG_FETCH_RETRY_MAXTIMEOUT=120000 \
    NPM_CONFIG_FETCH_TIMEOUT=600000

RUN npm install --global npm@11.6.2
COPY --from=dependency-manifests /app/package.json /app/package-lock.json ./
COPY packages/plugin-sdk ./packages/plugin-sdk
COPY scripts/docker/preflight-registry.mjs ./scripts/docker/preflight-registry.mjs
# The selected lock is generated from the pruned manifest (pinned first-party
# versions, inactive provider stacks removed) and differs from the contributor manifest,
# which still lists every provider. The build never re-resolves the tree; the
# drift check fails qualification if the committed lock no longer matches the
# pruned manifest, then npm ci installs from that exact lock. Lifecycle scripts
# are unnecessary here: Nuxt is prepared by the explicit build and the pinned
# better-sqlite3 package already contains both Linux bindings. The cache mount
# survives failed builds and retries.
RUN --mount=type=cache,target=/root/.npm \
    node scripts/docker/preflight-registry.mjs && \
    npm ci --ignore-scripts --no-audit --no-fund

COPY . .
# npm ci deliberately skips lifecycle scripts; apply the same checked-in
# dependency fixes as the contributor postinstall before compiling the app.
# Patches for providers this profile pruned are removed first, because
# patch-package fails on a patch whose package is not installed.
RUN node scripts/docker/prepare-manifest.mjs --prune-patches patches && \
    node node_modules/patch-package/index.js --error-on-fail
RUN node scripts/docker/prepare-backup-inspection.mjs
RUN node scripts/docker/prepare-remote-helper.mjs /tmp/or3-recovery-tools
# Restore the real release version while retaining the fixed production
# provider graph used for dependency installation.
RUN node scripts/docker/prepare-manifest.mjs package.json

ARG SSR_AUTH_ENABLED=false
ARG AUTH_PROVIDER=clerk
ARG OR3_GUEST_ACCESS_ENABLED=false
ARG OR3_AUTH_REGISTRATION_MODE=open
ARG OR3_AUTH_AUTO_PROVISION=true
ARG OR3_SYNC_ENABLED=false
ARG OR3_SYNC_PROVIDER=convex
ARG OR3_STORAGE_ENABLED=false
ARG OR3_ERROR_DIAGNOSTICS_ENABLED=false
ARG NUXT_PUBLIC_STORAGE_PROVIDER=convex

ENV SSR_AUTH_ENABLED=$SSR_AUTH_ENABLED \
    AUTH_PROVIDER=$AUTH_PROVIDER \
    OR3_GUEST_ACCESS_ENABLED=$OR3_GUEST_ACCESS_ENABLED \
    OR3_AUTH_REGISTRATION_MODE=$OR3_AUTH_REGISTRATION_MODE \
    OR3_AUTH_AUTO_PROVISION=$OR3_AUTH_AUTO_PROVISION \
    OR3_SYNC_ENABLED=$OR3_SYNC_ENABLED \
    OR3_SYNC_PROVIDER=$OR3_SYNC_PROVIDER \
    OR3_STORAGE_ENABLED=$OR3_STORAGE_ENABLED \
    NUXT_PUBLIC_ERROR_DIAGNOSTICS_ENABLED=$OR3_ERROR_DIAGNOSTICS_ENABLED \
    NUXT_PUBLIC_STORAGE_PROVIDER=$NUXT_PUBLIC_STORAGE_PROVIDER
RUN if [ "$OR3_DOCKER_PROFILE" = clerk-sqlite-s3 ]; then \
      test "$SSR_AUTH_ENABLED" = true && test "$AUTH_PROVIDER" = clerk && \
      test "$OR3_GUEST_ACCESS_ENABLED" = false && test "$OR3_AUTH_REGISTRATION_MODE" = invite_only && \
      test "$OR3_AUTH_AUTO_PROVISION" = false && test "$OR3_SYNC_ENABLED" = true && \
      test "$OR3_SYNC_PROVIDER" = sqlite && test "$OR3_STORAGE_ENABLED" = true && \
      test "$NUXT_PUBLIC_STORAGE_PROVIDER" = s3; \
    fi
# Cloud providers are initialized while Nitro prerenders routes. Supply only
# disposable build-time values here: real credentials and paths remain runtime
# environment values from Compose and are never copied into the image.
RUN if [ "$OR3_DOCKER_PROFILE" = clerk-sqlite-s3 ]; then \
      export NUXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_ZXhhbXBsZS5pbnZhbGlkJA \
        NUXT_CLERK_SECRET_KEY=sk_test_build_only OR3_PUBLIC_DOMAIN=chat.example.invalid \
        OR3_AUTH_INVITE_TOKEN_SECRET=or3-build-only-invite-token-not-for-runtime \
        OR3_STORAGE_S3_REGION=build-only OR3_STORAGE_S3_BUCKET=build-only-bucket \
        OR3_STORAGE_S3_ENDPOINT=https://storage.example.invalid \
        OR3_STORAGE_S3_ACCESS_KEY_ID=build-only OR3_STORAGE_S3_SECRET_ACCESS_KEY=build-only; \
    fi && \
    mkdir -p /tmp/or3-build/storage /tmp/or3-runtime-data/admin /tmp/or3-runtime-data/extensions && \
    chown -R 65532:65532 /tmp/or3-runtime-data && \
    OR3_BASIC_AUTH_DB_PATH=/tmp/or3-build/auth.sqlite \
    OR3_BASIC_AUTH_JWT_SECRET=or3-build-only-jwt-secret-not-for-runtime \
    OR3_BASIC_AUTH_REFRESH_SECRET=or3-build-only-refresh-secret-not-for-runtime \
    OR3_SQLITE_DB_PATH=/tmp/or3-build/sync.sqlite \
    OR3_STORAGE_FS_ROOT=/tmp/or3-build/storage \
    OR3_STORAGE_FS_TOKEN_SECRET=or3-build-only-storage-token-not-for-runtime \
    npm run build
# Trim what the runtime never reads. Server source maps need --enable-source-maps,
# which OR3 does not set, and the glibc Linux runtime cannot load the macOS,
# Windows or musl SQLite bindings. Both Linux architectures must remain.
RUN find .output/server -type f -name '*.map' -delete && \
    prebuilds=.output/server/node_modules/better-sqlite3/prebuilds && \
    rm -f "$prebuilds"/darwin-*.node "$prebuilds"/win32-*.node "$prebuilds"/linuxmusl-*.node && \
    test -s "$prebuilds/linux-x64.node" && test -s "$prebuilds/linux-arm64.node"

# The separately mounted vault uses the same immutable release image. Only its
# container receives database/master/operator volumes. No target-platform build.
FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4 AS vault-runtime

# Node supplies its own TLS. Start the application with Distroless base-nossl
# and add the Node distribution and Debian native libraries from the matching
# upstream image, including their licenses and package inventory.
FROM gcr.io/distroless/nodejs24-debian13:nonroot@sha256:5fdb66b60fd1637afb585b529db7d4a3c58df77d6deecae93e6fb918844497fe AS node-distribution
FROM --platform=$BUILDPLATFORM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS node-libraries
ARG TARGETARCH
COPY scripts/docker/vendor/libzstd/ /zstd/
RUN --mount=from=node-distribution,target=/source \
    set -eu; cd /source; mkdir /runtime; \
    for pkg in gcc-14-base libgcc-s1 libstdc++6 libgomp1; do \
      record=var/lib/dpkg/status.d/$pkg; \
      cp -a --parents "$record" "$record.md5sums" "usr/share/doc/$pkg" /runtime; \
      awk '{print $2}' "$record.md5sums" | xargs -r cp -a --parents --target-directory=/runtime; \
    done; \
    cp -a --parents usr/lib/*-linux-gnu/libstdc++.so.6 usr/lib/*-linux-gnu/libgomp.so.1 /runtime

# Use the architecture-matched Debian 13 security update for CVE-2026-124851.
RUN echo '23a6f8a774d5dceda5f759b4ecdcdd652dfbefbf8271912e6a7ab0ee3250dc75  /zstd/amd64.deb' | sha256sum -c - && \
    echo 'ab5ad90f986b315bfa12be50f438aa3453e32da3b29540844d2d847800d2ce08  /zstd/arm64.deb' | sha256sum -c - && \
    test "$(dpkg-deb --field /zstd/$TARGETARCH.deb Architecture)" = "$TARGETARCH" && \
    test "$(dpkg-deb --field /zstd/$TARGETARCH.deb Version)" = '1.5.7+dfsg-1+deb13u1' && \
    dpkg-deb --extract /zstd/$TARGETARCH.deb /runtime && \
    dpkg-deb --control /zstd/$TARGETARCH.deb /zstd/control && \
    cp /zstd/control/control /runtime/var/lib/dpkg/status.d/libzstd1 && \
    cp /zstd/control/md5sums /runtime/var/lib/dpkg/status.d/libzstd1.md5sums

# Static, multi-architecture video tools. No shell or package manager in runtime.
FROM mwader/static-ffmpeg:8.1.2@sha256:33f770f812cbfc3de96c547157fc9faf8bd95a36481753439ffa761045167585 AS video-tools
FROM gcr.io/distroless/base-nossl-debian13:nonroot@sha256:a6d287ece9070d33e24682f426e24c95f3ee30ca5a5ffc0826d6be87aba0441b AS runtime
COPY --from=video-tools /ffmpeg /ffprobe /usr/local/bin/
COPY --from=node-distribution /nodejs /nodejs
COPY --from=node-libraries /runtime/ /
COPY --from=patched-zlib /zlib/root/ /
COPY --from=patched-zlib /zlib/distroless/ /

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    OR3_EXTENSIONS_ROOT=/data/extensions \
    OR3_ADMIN_DATA_DIR=/data/admin
WORKDIR /app

COPY --from=vault-runtime /usr/local/bin/bun /usr/local/bin/bun
COPY --from=build /app/node_modules/@or3/secrets/dist/cli.js /app/vault/cli.js
COPY scripts/docker/vault-entrypoint.mjs /app/vault/entrypoint.mjs
COPY --from=build --chown=65532:65532 /app/.output ./.output
COPY shared/config/operator-config.mjs ./shared/config/operator-config.mjs
COPY --from=build --chown=65532:65532 /app/scripts/docker/runtime-entrypoint.mjs ./scripts/docker/runtime-entrypoint.mjs
COPY --from=build --chown=65532:65532 /app/scripts/docker/backup-inspect.mjs /app/scripts/docker/sync-history-reset.mjs /app/scripts/docker/backup-inspection-profile.json /app/scripts/docker/backup-read-classifier.cjs ./scripts/docker/
COPY --from=build --chown=65532:65532 /tmp/or3-recovery-tools/ ./scripts/docker/
COPY --from=build --chown=65532:65532 /tmp/or3-runtime-data /data
COPY --from=runtime-tools /bin/ /bin/

USER 65532:65532
EXPOSE 3000
VOLUME ["/data"]

ENTRYPOINT ["/nodejs/bin/node", "/app/scripts/docker/runtime-entrypoint.mjs"]
CMD ["/nodejs/bin/node", ".output/server/index.mjs"]
