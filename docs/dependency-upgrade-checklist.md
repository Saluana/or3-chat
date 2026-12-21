# OR3 Chat dependency upgrade checklist

Snapshot from 20 December 2026. The root Bun lockfile had 60 outdated direct entries. Of those, 26 had an update within the declared range. Recheck open targets before installing. Five of the seven follow-up trials are implemented as of 21 December. Node 26 and H3 remain deferred in the [major upgrade plan](major-dependency-upgrade-plan.md).

## 1. Security fixes first

The baseline from `bun audit` was 2 critical, 33 high, 19 moderate and 9 low findings. Confirm which dependency paths remain affected after each change.

- [x] Update root `cross-spawn` from 7.0.6 to 7.1.2 in both Bun and npm locks. The subsequent v8 trial below also updates the installer. All eight setup wizard journeys passed. Paths containing spaces passed on macOS. [Windows advisory](https://github.com/advisories/GHSA-ghv9-86vm-4v8m)
- [x] Deduplicate `vite-node → vite` from 8.3.5 onto root Vite 8.3.8. Confirmed dev startup and a CSS hot update without a page reload. [Vite advisory](https://github.com/advisories/GHSA-p4f5-76q4-ffq7)
- [x] Trace `node-forge` through `listhen` and `tar` through `@mapbox/node-pre-gyp`. Check for patched parent releases before considering overrides.
- [x] Review remaining affected copies of `css-what`, `glob`, `semver`, `minimatch`, `serialize-javascript`, `ws` and `terser`. Record unresolved paths and residual risk.
- [x] Resolve `node-forge` to 1.4.5 and override `ws` to 8.23.4 because Convex 1.51.0 pins 8.21.0.
- [x] Override `tar` to 8.1.12. The latest `@mapbox/node-pre-gyp` (2.0.3) still requests 7.x. Apply the [compatibility patch](../patches/README.md) and test packing and restoring a local archive.
- [ ] Verify Windows command launch with spaces on a native Windows runner.

**Residual audit findings** — After Nuxt PWA 2, Bun reports seven moderate and one low. Both Docker npm profiles report 16 moderate findings each, including parent packages. All three report zero high or critical findings. Remaining paths include `svgo → css-select → css-what`, `js-beautify → glob` and `readdir-glob → minimatch`. Review selector parsing and glob resource limits when compatible parents become available. The remaining fixes cross major versions.

## 2. Routine updates

Keep ESLint and its TypeScript plugins together. Pair Vitest with coverage. Check file imports, syntax highlighting and icon rendering after the relevant batches.

- [x] `@iconify-json/hugeicons` 1.2.36 → 1.2.37
- [x] `@iconify-json/lucide` 1.2.157 → 1.2.168
- [x] `@iconify-json/material-symbols` 1.2.101 → 1.2.103
- [x] `@iconify-json/simple-icons` 1.2.103 → 1.2.107
- [x] `@iconify-json/solar` 1.2.16 → 1.2.18
- [x] `@iconify-json/tabler` 1.2.46 → 1.2.53
- [x] `@cfworker/json-schema` 4.1.6 → 4.1.9 (pinned)
- [x] `@noble/hashes` 2.4.0 → 2.5.1
- [x] `@shikijs/langs` 4.6.0 → 4.7.0 (pinned)
- [x] `es-module-lexer` 3.0.5 → 3.0.6 (pinned)
- [x] `exsolve` 1.2.0 → 1.3.1
- [x] `fake-indexeddb` 6.2.8 → 6.2.9
- [x] `fflate` 0.8.3 → 0.8.4
- [x] `image-meta` 0.3.0 → 0.3.1
- [x] `lru-cache` 11.5.3 → 11.6.4
- [x] `mammoth` 1.13.0 → 1.13.1
- [x] `postcss` 8.5.33 → 8.5.35 (pinned)
- [x] `tailwind-merge` 3.7.0 → 3.7.3
- [x] `tsx` 4.23.15 → 4.23.16
- [x] `@types/react` 19.3.0 → 19.3.4
- [x] `eslint` 10.15.0 → 10.17.0
- [x] `@typescript-eslint/eslint-plugin` 8.73.0 → 8.76.0
- [x] `@typescript-eslint/parser` 8.73.0 → 8.76.0
- [x] `vitest` 5.1.1 → 5.1.2 (pinned)
- [x] `@vitest/coverage-v8` 5.1.1 → 5.1.2 (pinned)

## 3. UI and editor

Run `bun run test:e2e:scroll` and check keyboard navigation and dialogs. Upgrade all ten TipTap packages together. Open an existing document, edit a table and a mention, undo, save and reopen it.

- [x] `vue` 3.5.46 → 3.5.48 (pinned)
- [x] `@nuxt/ui` 4.13.0 → 4.13.3 (pinned)
- [x] `reka-ui` 2.11.0 → 2.12.0 (pinned)
- [x] `vue-router` 5.5.1 → 5.7.6
- [x] `@tanstack/vue-virtual` 3.13.52 → 3.14.4 (pinned)
- [x] `@tiptap/core` 3.35.0 → 3.35.3 (pinned)
- [x] `@tiptap/extension-image` 3.35.0 → 3.35.3 (pinned)
- [x] `@tiptap/extension-list` 3.35.0 → 3.35.3 (pinned)
- [x] `@tiptap/extension-mention` 3.35.0 → 3.35.3 (pinned)
- [x] `@tiptap/extension-table` 3.35.0 → 3.35.3 (pinned)
- [x] `@tiptap/extensions` 3.35.0 → 3.35.3 (pinned)
- [x] `@tiptap/pm` 3.35.0 → 3.35.3 (pinned)
- [x] `@tiptap/starter-kit` 3.35.0 → 3.35.3 (pinned)
- [x] `@tiptap/suggestion` 3.35.0 → 3.35.3 (pinned)
- [x] `@tiptap/vue-3` 3.35.0 → 3.35.3 (pinned)

## 4. Provider integrations

Test one provider at a time. Check S3 upload and retrieval, OpenRouter streaming and cancellation, and Convex reconnect and replay. Use local fixtures or the named integration harnesses.

- [x] `@aws-sdk/client-s3` 3.1156.0 → 3.1194.0
- [x] `@openrouter/sdk` 1.5.126 → 1.5.266
- [x] `convex` 1.51.0 → 1.52.0 (pinned)

## 5. Build and test tooling

Pair Nuxt with Kit. Check the selector parser override and preserve the separate Rolldown minifier alias. Verify both `bun run build` and `bun run generate:static`. Check browser binaries after the Playwright update.

- [x] `nuxt` 4.6.4 → 4.7.1 (pinned)
- [x] `@nuxt/kit` 4.6.4 → 4.7.1 (pinned)
- [x] `vite` 8.3.8 → 8.4.4 (pinned)
- [x] `@vitejs/plugin-vue` 6.0.11 → 6.1.2 (pinned)
- [x] `rolldown` 1.2.19 → 1.5.1 (pinned)
- [x] `rolldown-minifier` 1.3.3 → 1.5.1 (pinned)
- [x] `postcss-selector-parser` 7.1.7 → 7.2.1 (pinned)
- [x] `vue-tsc` 3.3.14 → 3.4.4 (pinned)
- [x] `jsdom` 31.0.1 → 31.3.0
- [x] `@playwright/test` 1.65.1 → 1.66.1

## 6. Major upgrades and runtime decisions

Evaluate each separately. Record a reason for any deferral.

- [x] Update `@types/node` 24.19.2 → 24.19.5. Defer 26.6.12 while the runtime is Node 24.
- [x] Update Node 24.22.1 → [24.24.0](https://nodejs.org/dist/v24.24.0/) in OR3 Chat, Clerk, S3 and SQLite. The application and its bundled packages require ^24.24.0 to match the Cloud package check. Verified all four worktrees, 34 CI pins, typechecks, nine installer tests, 42 host tests and 1,049 provider tests (21 skipped).
- [x] Verify Node 24.24.0 in both the Bookworm and distroless images on Linux arm64 and amd64. Both Bookworm variants include libc6 and libc-bin 2.36-9+deb12u15. Replace the vendored glibc installation with a build check for that minimum.
- [x] Build the arm64 dashboard operator and Clerk/SQLite/S3 application locally. Both reported Node 24.24.0. Native SQLite returned 42 for an in-memory query in the app container. Trivy 0.70.0 with the repository VEX file reported zero high or critical findings in the application image.
- [ ] Review the separate dashboard operator before release. The same Trivy database reported 150 high and six critical findings on 24.24.0, down from 171 high and six critical on 24.22.1. No new high or critical findings appeared. The remaining findings cover Debian packages, bundled npm dependencies, Docker CLI and Compose. Local comparison reports are in `output/node-24.24.0/`.
- [x] Upgrade Bun and `bun-types` to 1.5.0. Verified frozen install, both Docker profile locks, Nuxt typecheck, plugin compatibility, 137 marketplace tests, 11 skills tests and eight wizard journeys. The regenerated Nuxt snapshot reorders names while preserving all 310 import bindings. Verified the Docker index digest covers Linux amd64 and arm64. The published `@or3/secrets` CLI requires a separate Bun 1.3.14 runtime for source and Docker vaults. Verified 17 source lifecycle checks, two Cloud recovery cases and the six-step Docker vault drill on disposable data.
- [x] Upgrade the app, wizard and installer to `cross-spawn` 8.0.0 with named ESM imports and bundled types. On macOS, typechecking, 155 focused tests, 9 installer tests and all 8 wizard journeys passed. Node and Bun handled spaces, quotes, missing commands, exit codes and signals. Both Docker lock checks and frozen install passed. No high or critical audit findings. Native Windows and Linux still need coverage.
- [x] Trial [VueUse 15](https://github.com/vueuse/vueuse/releases/tag/v15.0.0) with `@vueuse/core` 15.1.0 in the app and 14.4.0 retained for Nuxt UI, Reka and integrations. Verified HelpChat throttle settings, debounce cancellation and shop events. Frozen install, both Docker locks, typecheck, 10,235 tests (14 skipped), 31 Chromium journeys and both builds passed. Welcome and desktop images match with the Nuxt dev badge excluded. Six mobile illustration pixels differ. See local `output/playwright/dependency-upgrades/vueuse-*.png`.
- [ ] Resolve production size limits before release. `bun run performance:production-build:check` already failed on the saved static baseline (14,147,624 JS bytes and 19,525,362 precache bytes). VueUse trial static totals rose by 7,143 bytes each. SSR measured 14,179,365 JS bytes, 1,000,144 CSS bytes and 19,706,662 precache bytes. The limits remain unchanged.
- [x] Upgrade `@vite-pwa/nuxt` 1.1.1 → 2.0.5. Replace the Workbox 7 patch with native eight-request batches in `@vite-pwa/workbox-build` 8.0.15 and remove the old Vite plugin override. See verification below.
- [x] Upgrade `tsc` from 5.9.3 to 7.1.2 for server, Node, SDK and contract checks. Retain the TypeScript 6.0.3 JavaScript API for Vue, ESLint and generators. See [verification](#typescript-and-bun-verification).
- [ ] Confirm Nitro compatibility before the [H3 migration](https://h3.dev/migration) from `h3` 1.15.11 → 2.1.2. Review native request access and test authentication, error responses and streaming.

## 7. Separate package manifests

- [x] In `packages/marketplace-cli`, align Vue with the host and update Acorn 8.19.0 → 8.19.2. Run `bun run marketplace:submit:test`.
- [x] In `packages/hosted-billing`, evaluate Stripe 23.3.0 → 23.4.0. Run `bun run type-check:hosted-billing` and test webhook handling.
- [x] In `packages/plugin-sdk`, check resolved React 19, React DOM and type versions against the declared ranges. Coordinate TypeScript with the host.

## 8. Production provider worktrees

Changes are local. The host continues to require the existing published provider versions. No package version, release tag or environment was changed. Clerk 3.2.1 requires the updated provider artifact. The local packed-install test exercised it separately.

- [x] Clerk 0.0.15 source — update `@clerk/nuxt` 3.1.44 → 3.2.1, Vue and the build tools. 43 tests passed.
- [x] S3 0.0.20 source — update both AWS client and presigner to 3.1194.0. Update the SQLite test dependency to 0.0.38. 257 tests passed and 10 skipped.
- [x] SQLite 0.0.38 source — update Kysely to 0.28.21 and optional better-sqlite3 to 13.2.0. 749 tests passed and 11 skipped. The live host contract passed. The separate integration suite verified its required clean host commit `2f3468214` with 355 passing and two skipped.
- [x] All three — frozen install, Nuxt 4.7.1, build, standalone and project typechecks. S3 and SQLite lint passed. Each provider audit went from one critical, 21 high and eight moderate to five moderate. Each development install uses the tar override with a prepare-time compatibility patch.
- [x] Install the three local tarballs together in a disposable host copy. Typecheck and run the storage, wizard, webhook, maintenance and job authorization suites. All 410 selected tests passed. No live credentials, paid calls, production writes or provider publication were needed.

## TypeScript and Bun verification

- [x] Check `tsc --version` on macOS arm64 with Bun 1.5.0 and Node 24.22.1. A clean frozen Bun install and npm 11.6.2 installs for Basic/SQLite/filesystem and Clerk/SQLite/S3 selected 7.1.2. Both lock-drift checks passed. The host Bun audit reported seven moderate and one low finding. Neither npm profile reported high or critical findings.
- [x] Run `bun run type-check`, hosted billing checks, targeted ESLint, the SDK build, plugin contracts, minimal SDK consumer, example builds, provider host fixtures and compatibility checks. The ledger verified 39 modules, 620 exports, 293 callables and 310 auto-imports. Public API snapshots were unchanged.
- [x] Run `bun run test:changed --bail=0 --maxWorkers=4`. All 10,237 active tests passed and 14 were skipped. A gallery pagination test timed out on the first run. All 21 gallery tests passed in isolation and again in the full rerun.
- [x] Rebuild and typecheck Clerk, S3 and SQLite with Bun 1.5.0. Across those three worktrees 1,049 tests passed and 21 were skipped.
- [x] Run `bun run build` and `bun run generate:static`. Both passed. Playwright screenshots for welcome, desktop light and dark, and mobile dark matched the previous PWA build pixel for pixel. All 15 CSS and 27 WOFF2 assets under `_nuxt` matched byte for byte. Local evidence is under `output/playwright/dependency-upgrades/majors/typescript-bun/`.
- [ ] The existing production size check still fails. Static JavaScript stayed at 14,155,985 bytes. The 374 precache entries grew by 157 bytes to 19,535,634 bytes, from two documentation JSON files and five HTML files. Limits are unchanged.

## Nuxt PWA 2 verification

- [x] Frozen Bun install, npm 11.6.2 dry-run installs and lock-drift checks for both Docker profiles, typecheck, SSR build and static generation passed. The changed suite passed 10,236 tests with 14 skipped. After adding the static payload fix, reran typecheck, static generation and all 14 worker and performance tests.
- [x] Check the emitted worker and precache with `bun run performance:production-build:check`. Both builds include the documentation index and StreamSaver bypass before Workbox. All 371 SSR and 374 static precache entries exist. The web manifest is unchanged. The size failures remain open below.
- [x] Serve each build on localhost and run `tests/e2e/network-assets.offline.spec.ts` with `PW_SKIP_WEB_SERVER=true` and the matching `PW_PORT`. Static Chromium passed offline themes, mobile cold startup, drafts, document recovery, search, file upload and download. The disposable SSR build passed the theme and anonymous lock-screen cases. Authenticated cloud offline sync was not exercised.
- [x] Compare Chrome screenshots with the previous static build. Welcome, desktop light and dark, and mobile dark matched exactly. On a disposable origin, switch between the previous and next builds with two open tabs. Both directions preserved the old controller until the last tab closed. Clearing the HTTP cache and reopening offline preserved the draft. A failed install left the old worker able to edit and restore a document. Local evidence is under `output/playwright/dependency-upgrades/majors/`.
- [x] Verify offline callback navigation, theme CSS with a version parameter, documentation and Nuxt payloads. The new static alias accepts a sole UUID build parameter on precached payloads. Adding a second query parameter did not return the cached payload.
- [ ] Keep release on hold for the existing asset budgets. Final static JS and precache measured 14,155,985 and 19,535,477 bytes. SSR JS, CSS and precache measured 14,180,545, 1,000,144 and 19,708,213 bytes. No limits were increased.
- [ ] Investigate existing offline hydration and missing build metadata warnings on both sides of the upgrade. Mutable build metadata remains excluded. The disposable SSR server logged `NUXT_E1001` before and after the PWA upgrade while returning HTTP 200.

## Non-major verification

- [x] Use Node 24.22.1 and Bun 1.3.14. Run `bun install --frozen-lockfile`, `bun run type-check`, `bun run test:changed --bail=0` (10,235 passed, 14 skipped), `bun run build` and `bun run generate:static`. The SSR build uses disposable local Basic Auth, SQLite and filesystem settings.
- [x] Check the Basic and Clerk projected locks with `bun run check:lock-drift`, then install with npm 11.6.2 using `npm ci --ignore-scripts` and apply the four patches explicitly. Both passed on macOS. No Docker image was published.
- [x] Run the marketplace suite with Acorn 8.19.2 and Vue 3.5.48 (137 passed), hosted billing tests (134 passed), billing typecheck and the plugin SDK typecheck. Keep peer ranges compatible for React 19 consumers.
- [x] Run 31 targeted Chromium cases from the scroll, production chat and production document suites. The selection covers scroll anchoring, prompt persistence, new project chats, document editing, table controls, paste undo/redo, image alignment and offline recovery. Direct mention editing was not manually exercised.
- [x] Confirm the Nuxt 4.7 development server links only the active theme. Light and dark desktop captures match the original. Mobile matches the security pass. The welcome comparison differs around the dismiss icon (78 pixels). Local evidence is in `output/playwright/dependency-upgrades/fixed-*.png`.
- [ ] Resolve 21 browser failures that also failed on the security-only baseline. These cover sidebar animation expectations, pinned items, Files, context recovery and compaction. See the local list in `output/playwright/dependency-upgrades/comparison.md`. The first broad run was stopped after 80 of 186 cases. Focused reruns use the updated selectors and wait for project tab activation.
- [ ] Qualify native Windows launch behavior, paid S3 operations and live third-party authentication separately before release.

## Security and routine verification

Compared with commit `0149fda40` in a separate worktree on macOS, using Node 24.22.1 and Bun 1.3.14. This covers sections 1 and 2 and the Node 24 type patch.

- [x] Install from scratch with `bun install --frozen-lockfile`. Confirm all 25 routine versions, `cross-spawn` and Node types against the installed packages and both npm locks.
- [x] Run `bun run check:lock-drift` for each Docker profile, then `npm ci --dry-run --ignore-scripts` with npm 11.6.2 in each projected manifest directory.
- [x] Run `bun run type-check` with the Basic Auth, SQLite and filesystem CI environment and `bun run test:changed` (10,234 passed, 14 skipped).
- [x] Repeat `bun audit --audit-level=high` and review both projected npm audits.
- [x] Run `bun run test:e2e:setup-wizard` and the archive tests. The ZIP test helper restores a missing data-descriptor flag in fflate 0.8.4 streaming fixtures. Production archive validation is unchanged.
- [x] Compare the welcome dialog and workspace in Chrome at 1440 × 900 in light and dark modes. All three captures were byte-identical. At 390 × 844 in dark mode six pixels in the illustration differed by one channel level. The three Solar aliases used by Blank resolve to the same SVG bodies. Local screenshots are in `output/playwright/dependency-upgrades/`.

## Verification for each future batch

- [ ] Capture `bun outdated`, `bun audit` and any pre-existing test failures before updating.
- [ ] Review manifest and lockfile diffs, including any affected overlay. Run `bun run check:lock-drift`.
- [ ] Run `bun run type-check`, `bun run test:changed` and the focused checks above. Record commands, outcomes and skipped platforms.
- [ ] Repeat `bun audit` and confirm the intended versions resolved. Mark items complete only after verification.
