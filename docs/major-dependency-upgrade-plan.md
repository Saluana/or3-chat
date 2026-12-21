# Major dependency decisions for OR3

Updated 21 December 2026 · Approved trials for cross-spawn 8, VueUse 15, Nuxt PWA 2, Bun 1.5 and TypeScript 7

**Recommendation** — Keep Node 24.24.0. Use Bun 1.5.0 and TypeScript 7.1.2 for native checks. Keep the 6.0.3 compiler API for Vue, ESLint and generation until those tools support 7. Wait for a coordinated server upgrade before switching H3.

These seven direct updates were identified by `bun outdated`. See the [checklist](dependency-upgrade-checklist.md) for completed checks. Recheck versions and advisories before starting each change.

| Order | Current → candidate | Decision requested | Main reason |
| --- | --- | --- | --- |
| 1 | cross-spawn 7.1.2 → 8.0.0 | Migrated on macOS | Small, identifiable API change. Windows coverage needed. |
| 2 | @vueuse/core 14.4.0 → 15.1.0 | Tested in isolation, release held for size budgets | Shared state and timer behavior need inspection. Nuxt UI still requests 14.x. |
| 3 | Bun and bun-types 1.3.14 → 1.5.0 | Implemented, container drill pending | New build and test defaults affect CI, scripts and lockfiles. |
| 4 | @vite-pwa/nuxt 1.1.1 → 2.0.5 | Implemented and tested locally | A service worker can outlive a rollback. |
| 5 | Node 24 and @types/node 24.19.5 → Node 26 and 26.6.12 types | Retain 24 until a parallel CI lane passes | Runtime, native SQLite and deployment images must agree. |
| 6 | TypeScript 5.9.3 → 7.1.2 | Implemented with a separate 6.0.3 API dependency | The parser excludes 7 and Vue tooling and build scripts import the JS compiler. |
| 7 | H3 1.15.11 → 2.1.2 | Defer | The running Nitro 2.14.0 stack resolves H3 ^1.15.11. |

## Verification and rollback

- Preserve the tested non-major changes as a separate baseline in each repository. Start each trial from a clean worktree. Keep runtime, framework and provider migrations separate so failures have a clear cause.
- Record the Node and Bun versions, both Docker profile graphs, audit reports and browser snapshots. Rerun the known failing browser cases listed in the [upgrade checklist](dependency-upgrade-checklist.md) on the same machine. Require a passing comparison for any affected workflow before accepting its migration.
- Use disposable local state. Run the repository scripts for typechecking, tests and both builds. Verify a frozen install, both npm profile checks, and no high or critical audit findings. Use the full Clerk lock export procedure in [releasing.md](releasing.md) before editing the Basic lock.
- For a failed trial, revert only that trial's manifest, source, patches and locks together. Reinstall the prior frozen locks and repeat the failing test. Never clear a user workspace, IndexedDB, storage bucket or production cache to make a downgrade pass.

## 1. Process launching

The [v8 release notes](https://github.com/moxystudio/node-cross-spawn/releases/tag/v8.0.0) document named exports and a Node 22.13 minimum. Our Node 24 baseline qualifies. Transitive callers retain patched 7.1.2. Windows and Linux verification remain open.

1. Change the default imports in `scripts/cli/{dev,nuxt-task,or3-cloud}.ts`, `server/wizard/index.ts` `shared/cloud/wizard/{deploy,package-manager}.ts` and `packages/create-or3-chat/src/index.mjs` to named `spawn`. Use `spawnSync` for the synchronous runtime probe. Update the wizard contract mock. Remove the direct DefinitelyTyped package after checking the bundled types.
2. Exercise installer and wizard from directories containing spaces on Windows, macOS and Linux. Include npm and Bun shims, arguments with quotes, a missing executable, propagation of nonzero exit codes and termination of the child process. Run `bun run test:e2e:setup-wizard` and the installer package tests.
3. Keep transitive 7.x consumers on compatible patched versions. Stop if launch behavior changes or requires enabling a shell for untrusted input.

## 2. VueUse

The [v15 notes](https://github.com/vueuse/vueuse/releases/tag/v15.0.0) change trailing throttling, timer options and several composables. There are 65 app files importing core. The only direct `useThrottleFn` call found, in `HelpChat.vue`, already passes trailing and leading explicitly. Preserve those arguments.

- Inspect timer options on attachment popovers, document autosave, editor suggestions and resize handlers. Check cancellation on pane switches, unmount, offline transitions and rapid edits. Keep a saved document open in two tabs and confirm neither edit is silently overwritten.
- Check the resolved dependency graph. Nuxt UI 4.13.3 requests core, shared and integrations on ^14.4.0. Avoid forcing its internals to 15. Check event buses, shared composables, object URL cleanup and whether the bundle now includes two copies. Defer if shared state splits or the size budget fails.
- Run the scrolling suite and document recovery journeys. Compare light, dark, mobile and keyboard navigation to the fixed baseline.

## 3. Bun

[Bun 1.5](https://bun.sh/blog/bun-v1.5) changes production defaults for serving and builds and requires awaiting asynchronous test assertions. Check this independently of Node.

- Use a project-local trial binary. Inspect changes from each intervening release. Run 1.3.14 and the candidate against the same checkout before changing pins. Compare frozen installs, lifecycle script handling, patch application, generated CLI output and lock churn.
- Review `Bun.serve` in test servers and `bun build` in the cloud CLI. Explicitly select development behavior for fixtures that need it. Check async assertions and temporary-server teardown. Test Bun SQLite and the Node SQLite path separately.
- Move the package manager field, bun-types, provider pins, CI setup, installer constraints and digest-pinned Docker Bun stage together only after both builds, wizard, marketplace tests, provider tests and artifact checks pass. Keep an old-runner lane until a clean rollback is proven.

## 4. PWA and offline updates

The trial uses the Workbox 8 generator and its native parallel installer. The [verification record](dependency-upgrade-checklist.md#nuxt-pwa-2-verification) lists successful journeys and the remaining release blockers.

[Nuxt PWA 2.0.5 metadata](https://registry.npmjs.org/@vite-pwa%2fnuxt/2.0.5) lists Kit ^4.7.0, a separate Vite adapter and Workbox build 8. The upgraded host meets the Kit floor. Review the [module release](https://github.com/vite-pwa/nuxt/releases/tag/v2.0.5) and the installed adapter declarations before changing configuration.

1. Reconcile the `vite-plugin-pwa` override, `workbox-precaching` patch and the `workbox-build` type import in `shared/config/pwa-cache.ts`. Remove a patch only when a test verifies the behavior it protects. Compare emitted worker registration and precache entries in both builds.
2. Preserve prompt-based activation, no forced reload, both navigation exclusions, SSR fallback behavior and versioned theme aliases. Verify authorized requests, range responses and private API replies never enter the public cache.
3. Serve build A on a disposable origin, open two tabs, edit offline, then replace it with B. Verify A's lazy editor and workers remain available until both tabs close. Reopen B offline and confirm the saved edit, search, file access and callback route. Repeat B → A at the same origin with existing caches. Stop on stale mixed chunks, private caching or draft loss.

## 5. Node and types

The [Node release schedule](https://nodejs.org/en/about/previous-releases) lists both 24 and 26 as LTS. Keep production on the supported 24 line while testing 26.

- Add a Node 26 CI comparison using the same Bun version. Rebuild native dependencies on clean Linux and macOS runners. Verify better-sqlite3 and libSQL loading, WAL recovery, migrations on copies, worker threads, HTTPS restarts, streaming cancellation and SSR startup.
- Align engines, Node types, generated projects, provider CI and Docker base image digests only after the runtime passes. Keep release operations and image promotion subject to separate authorization.

## 6. TypeScript

The [6.0 migration notes](https://www.typescriptlang.org/docs/handbook/release-notes/typescript-6-0.html) and [7.1 announcement](https://devblogs.microsoft.com/typescript/announcing-typescript-7-1/) describe the transition. The installed `@typescript-eslint/parser` 8.76.0 declares >=4.8.4 and <6.1.0. The [7.1.2 package](https://registry.npmjs.org/typescript/7.1.2) ships platform-specific compiler binaries.

Bun 1.5.0 fixed the alias resolution failure reproduced on 1.3.14. The first side-by-side layout still selected the version 6 `tsc` after `npm ci`. With the native package aliased as `tsc7`, clean Bun installs and both npm profiles selected 7.1.2. The host scripts call its CLI by path to avoid relying on which package links the binary first.

- `bun run type-check` runs the Vue-aware Nuxt check followed by native checks for the generated server and Node projects. Plugin contracts, the minimal consumer and SDK declarations use 7.1.2. The SDK also pins 7.1.2 for independent installs.
- Keep `typescript` pinned to 6.0.3 for `vue-tsc`, ESLint, provider contract generation and plugin tooling. Removing this pin requires compatible Vue and parser releases and a migration of the JavaScript API consumers. Retain the Vue check for component props and methods.
- The compatibility ledger and public API snapshots passed unchanged. Recheck native binaries on supported CI platforms before release. See the [verification record](dependency-upgrade-checklist.md#typescript-and-bun-verification).

## 7. H3 and Nitro

The [H3 migration guide](https://h3.dev/migration) changes the request model and router APIs. The host has 506 server files importing H3 and 33 using `event.node`. A transitive H3 2 copy does not establish Nitro compatibility.

- Wait for a Nuxt/Nitro combination supporting H3 2 across the host and providers. Keep both major versions out of the same request path. Start with an inventory of handlers, middleware, error and header translation, body limits, Node-specific streams and provider shims.
- Port one read-only route in a disposable harness. Compare status, headers, cookies, redirects, typed errors, aborts and streamed backpressure. Expand to Basic and Clerk authentication, SQLite workspace isolation and S3 upload, download and deletion contracts. Test unauthorized and cross-workspace access explicitly.
- Require static builds to remain server-SDK free. Preserve authorization, rate limits, credential custody, generation recovery and durable sync semantics. Obtain approval before any data-contract change.

## Provider follow-up

- Clerk's dev-only jsdom 28 → 31, vue-tsc 2 → 3 and Vitest 4 → 5 across providers need independent test-tool changes. Validate connected pointer targets and mocks just as in the host.
- Move ESLint 9 → 10 with its matching JS configuration and parser support in SQLite and S3. Review the better-sqlite3 type package separately against the installed native driver.
- Keep SQLite on Kysely 0.28.21 until reviewing 0.29 as a potentially breaking pre-1.0 change. Test migrations, query output, ordering, transactions and recovery against copied databases. Do not bundle it with a runtime migration.
- Reassess the temporary tar override and node-pre-gyp patch when its parent supports tar 8. Verify the packed consumer install and local archive round trip before removal.

**Approval boundary** — Only the five named trials are approved. Other migrations, publishing, deployment and production testing require separate approval.
