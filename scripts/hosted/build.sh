#!/usr/bin/env bash
# One build profile for the initial qualified image and later UI releases.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
# Linked worktrees share the Docker daemon and its memory budget.
lock="$(git rev-parse --git-common-dir)/or3-hosted-build.lock"
if ! mkdir "$lock"; then
    echo "Hosted build lock unavailable: $lock. Check for an active build before clearing a stale lock." >&2
    exit 1
fi
trap 'rmdir "$lock"' EXIT
revision=$(git rev-parse HEAD)
if [[ $# -gt 1 || ${1:-$revision} != "$revision" || -n $(git status --porcelain --untracked-files=all) ]]; then
    echo "Expected a clean checkout at the requested commit." >&2
    exit 1
fi
tag=or3-production:ui-$revision
if docker image inspect "$tag" >/dev/null 2>&1; then
    echo "Local image already exists. Verify its provenance before reusing $tag" >&2
    exit 1
fi
# Git supplies the context. Ignored credentials, dependencies and caches stay out.
context=$(mktemp -d)
trap 'rm -rf "$context"; rmdir "$lock"' EXIT
git archive --format=tar "$revision" | tar -xf - -C "$context"
# Never enable billing in the standard Dockerfile or the public profiles.
(cd "$context" && patch -F 0 -p1 < scripts/hosted/billing.patch)
version=$(node -p 'require(process.argv[1]).version' "$context/package.json")
args=()
while read -r setting; do args+=(--build-arg "$setting"); done < "$context/scripts/hosted/profile.env"
docker buildx build --load --platform linux/amd64 \
    --label "org.opencontainers.image.revision=$revision" --tag "$tag" \
    --label "org.opencontainers.image.version=$version" "${args[@]}" "$context"
docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}' "$tag"
