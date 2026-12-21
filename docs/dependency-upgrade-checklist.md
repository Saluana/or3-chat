# OR3 Chat dependency upgrade checklist

Snapshot from 20 December 2026. The root Bun lockfile had 60 outdated direct entries. Of those, 26 had an update within the declared range. Targets below are candidates. Recheck them before installing.

## 1. Security fixes first

The baseline from `bun audit` was 2 critical, 33 high, 19 moderate and 9 low findings. Confirm which dependency paths remain affected after each change.

- [ ] Update root `cross-spawn` from 7.0.6 to 7.1.2 in both Bun and npm locks. Keep the installer on its existing 7.x range. Run `bun run test:e2e:setup-wizard` and check Windows launch paths with spaces. [Windows advisory](https://github.com/advisories/GHSA-ghv9-86vm-4v8m)
- [ ] Refresh the nested `vite-node → vite` resolution from 8.3.5 to a patched version (8.3.7 or newer in 8.3.x). Root Vite is already 8.3.8. Verify dev startup and hot reload. [Vite advisory](https://github.com/advisories/GHSA-p4f5-76q4-ffq7)
- [ ] Trace `node-forge` through `listhen` and `tar` through `@mapbox/node-pre-gyp`. Check for patched parent releases before considering overrides.
- [ ] Review remaining affected copies of `css-what`, `glob`, `semver`, `minimatch`, `serialize-javascript`, `ws` and `terser`. Record unresolved paths and residual risk.

## 2. Routine updates

Keep ESLint and its TypeScript plugins together. Pair Vitest with coverage. Check file imports, syntax highlighting and icon rendering after the relevant batches.

- [ ] `@iconify-json/hugeicons` 1.2.36 → 1.2.37
- [ ] `@iconify-json/lucide` 1.2.157 → 1.2.168
- [ ] `@iconify-json/material-symbols` 1.2.101 → 1.2.103
- [ ] `@iconify-json/simple-icons` 1.2.103 → 1.2.107
- [ ] `@iconify-json/solar` 1.2.16 → 1.2.18
- [ ] `@iconify-json/tabler` 1.2.46 → 1.2.53
- [ ] `@cfworker/json-schema` 4.1.6 → 4.1.9 (pinned)
- [ ] `@noble/hashes` 2.4.0 → 2.5.1
- [ ] `@shikijs/langs` 4.6.0 → 4.7.0 (pinned)
- [ ] `es-module-lexer` 3.0.5 → 3.0.6 (pinned)
- [ ] `exsolve` 1.2.0 → 1.3.1
- [ ] `fake-indexeddb` 6.2.8 → 6.2.9
- [ ] `fflate` 0.8.3 → 0.8.4
- [ ] `image-meta` 0.3.0 → 0.3.1
- [ ] `lru-cache` 11.5.3 → 11.6.4
- [ ] `mammoth` 1.13.0 → 1.13.1
- [ ] `postcss` 8.5.33 → 8.5.35 (pinned)
- [ ] `tailwind-merge` 3.7.0 → 3.7.3
- [ ] `tsx` 4.23.15 → 4.23.16
- [ ] `@types/react` 19.3.0 → 19.3.4
- [ ] `eslint` 10.15.0 → 10.17.0
- [ ] `@typescript-eslint/eslint-plugin` 8.73.0 → 8.76.0
- [ ] `@typescript-eslint/parser` 8.73.0 → 8.76.0
- [ ] `vitest` 5.1.1 → 5.1.2 (pinned)
- [ ] `@vitest/coverage-v8` 5.1.1 → 5.1.2 (pinned)

## 3. UI and editor

Run `bun run test:e2e:scroll` and check keyboard navigation and dialogs. Upgrade all ten TipTap packages together. Open an existing document, edit a table and a mention, undo, save and reopen it.

- [ ] `vue` 3.5.46 → 3.5.48 (pinned)
- [ ] `@nuxt/ui` 4.13.0 → 4.13.3 (pinned)
- [ ] `reka-ui` 2.11.0 → 2.12.0 (pinned)
- [ ] `vue-router` 5.5.1 → 5.7.6
- [ ] `@tanstack/vue-virtual` 3.13.52 → 3.14.4 (pinned)
- [ ] `@tiptap/core` 3.35.0 → 3.35.3 (pinned)
- [ ] `@tiptap/extension-image` 3.35.0 → 3.35.3 (pinned)
- [ ] `@tiptap/extension-list` 3.35.0 → 3.35.3 (pinned)
- [ ] `@tiptap/extension-mention` 3.35.0 → 3.35.3 (pinned)
- [ ] `@tiptap/extension-table` 3.35.0 → 3.35.3 (pinned)
- [ ] `@tiptap/extensions` 3.35.0 → 3.35.3 (pinned)
- [ ] `@tiptap/pm` 3.35.0 → 3.35.3 (pinned)
- [ ] `@tiptap/starter-kit` 3.35.0 → 3.35.3 (pinned)
- [ ] `@tiptap/suggestion` 3.35.0 → 3.35.3 (pinned)
- [ ] `@tiptap/vue-3` 3.35.0 → 3.35.3 (pinned)

## 4. Provider integrations

Test one provider at a time. Check S3 upload and retrieval, OpenRouter streaming and cancellation, and Convex reconnect and replay. Use local fixtures or the named integration harnesses.

- [ ] `@aws-sdk/client-s3` 3.1156.0 → 3.1194.0
- [ ] `@openrouter/sdk` 1.5.126 → 1.5.266
- [ ] `convex` 1.51.0 → 1.52.0 (pinned)

## 5. Build and test tooling

Pair Nuxt with Kit. Check the selector parser override and preserve the separate Rolldown minifier alias. Verify both `bun run build` and `bun run generate:static`. Check browser binaries after the Playwright update.

- [ ] `nuxt` 4.6.4 → 4.7.1 (pinned)
- [ ] `@nuxt/kit` 4.6.4 → 4.7.1 (pinned)
- [ ] `vite` 8.3.8 → 8.4.4 (pinned)
- [ ] `@vitejs/plugin-vue` 6.0.11 → 6.1.2 (pinned)
- [ ] `rolldown` 1.2.19 → 1.5.1 (pinned)
- [ ] `rolldown-minifier` 1.3.3 → 1.5.1 (pinned)
- [ ] `postcss-selector-parser` 7.1.7 → 7.2.1 (pinned)
- [ ] `vue-tsc` 3.3.14 → 3.4.4 (pinned)
- [ ] `jsdom` 31.0.1 → 31.3.0
- [ ] `@playwright/test` 1.65.1 → 1.66.1

## 6. Major upgrades and runtime decisions

Evaluate each separately. Record a reason for any deferral.

- [ ] Update `@types/node` 24.19.2 → 24.19.5. Defer 26.6.12 while the runtime is Node 24.
- [ ] Keep `bun-types` on 1.3.14 until evaluating Bun 1.5.0 with the package manager pin.
- [ ] Evaluate `cross-spawn` 8.0.0 after the security fix. Check ESM imports, bundled types and installer compatibility.
- [ ] Review [VueUse 15 changes](https://github.com/vueuse/vueuse/releases/tag/v15.0.0) before updating `@vueuse/core` 14.4.0 → 15.1.0. Check throttled scrolling in HelpChat.
- [ ] Evaluate `@vite-pwa/nuxt` 1.1.1 → 2.0.5. Review the `vite-plugin-pwa` override and test offline reload, cache upgrades and SSR fallback.
- [ ] Evaluate `typescript` 5.9.3 → 7.1.2 against generated Nuxt types, Vue tooling, ESLint and the plugin SDK.
- [ ] Confirm Nitro compatibility before the [H3 migration](https://h3.dev/migration) from `h3` 1.15.11 → 2.1.2. Review native request access and test authentication, error responses and streaming.

## 7. Separate package manifests

- [ ] In `packages/marketplace-cli`, align Vue with the host and update Acorn 8.19.0 → 8.19.2. Run `bun run marketplace:submit:test`.
- [ ] In `packages/hosted-billing`, evaluate Stripe 23.3.0 → 23.4.0. Run `bun run type-check:hosted-billing` and test webhook handling.
- [ ] In `packages/plugin-sdk`, check resolved React 19, React DOM and type versions against the declared ranges. Coordinate TypeScript with the host.

## Verification for each batch

- [ ] Capture `bun outdated`, `bun audit` and any pre-existing test failures before updating.
- [ ] Review manifest and lockfile diffs, including any affected overlay. Run `bun run check:lock-drift`.
- [ ] Run `bun run type-check`, `bun run test:changed` and the focused checks above. Record commands, outcomes and skipped platforms.
- [ ] Repeat `bun audit` and confirm the intended versions resolved. Mark items complete only after verification.
