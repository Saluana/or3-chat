#!/usr/bin/env bash
set -euo pipefail
base=$1
shift
set -a
source "$(dirname "$0")/profile.env"
set +a
export NODE_OPTIONS=--max-old-space-size=6144
export NUXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_ZXhhbXBsZS5pbnZhbGlkJA
export NUXT_CLERK_SECRET_KEY=sk_test_build_only OR3_PUBLIC_DOMAIN=chat.example.invalid
export OR3_AUTH_INVITE_TOKEN_SECRET=or3-build-only-invite-token-not-for-runtime
export OR3_STORAGE_S3_REGION=build-only OR3_STORAGE_S3_BUCKET=build-only-bucket
export OR3_STORAGE_S3_ENDPOINT=https://storage.example.invalid
export OR3_STORAGE_S3_ACCESS_KEY_ID=build-only OR3_STORAGE_S3_SECRET_ACCESS_KEY=build-only
export OR3_HOSTED_BILLING_ENABLED=true
if (( $# )); then bun run eslint --no-warn-ignored -- "$@"; fi
node --test scripts/__tests__/deploy-ui.test.mjs
python3 -B scripts/hosted/test_rollout.py
bun run type-check
bun run vitest run --changed="$base" '--project=!live' --passWithNoTests
