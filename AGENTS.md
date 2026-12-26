# OR3 Chat

Use Bun and the repository scripts, which select Node for SQLite. Start with `bun run dev`. Use targeted suites or `bun run test:changed`. Reserve `test:full` for high-risk or cross-cutting work and release qualification. Use the named E2E harnesses for paid calls or credential changes. Commit format is `[Type] Short description`.

Find guides in `public/_documentation/docmap.json` and feature owners in `public/_documentation/start/source-map.md`. Verify APIs against current types and callers. Update docs and docmap for public changes.

## Compute

This Mac is often shared by several agents. Prefer targeted tests and `bun run lint:changed -- <files>` while iterating. When other agents are active, run full builds, full lints, Docker builds and browser suites through `node scripts/compute/heavy-lock.mjs -- <command>` so they take turns. Use worktrees instead of copying the repository, and stop the servers and browsers you start. `node scripts/compute/worktree-hygiene.mjs --sizes` reports reclaimable caches.

## Plugin provider integration

Before adding an AI route or plugin-specific branch, read `packages/plugin-sdk/README.md` and `public/_documentation/plugins/plugin-sdk.md`. Check the existing provider clients, the capability bridge and sibling worktrees. Use the reviewed operation registry for managed generation. Keep tool names, model defaults, schemas and product actions in the external package. Extend the existing host adapter and its tests for missing capabilities. Never add a duplicate proxy or put credentials in plugin code.

## Runtime and trust

- Keep static builds independent of server SDKs. Gate SSR modules and register provider implementations through Nitro. Keep server credentials server-only and secrets out of logs and localStorage.
- Use supported SDK entry points for installable plugins. Check host support and grants. Never fall back from isolated to trusted execution. Dispose registrations on teardown, replacement and HMR.
- Authorize SSR operations with `can()`. Keep existing route protections. Distinguish internal user IDs from external identities. Use `persistUserApiKey()` for user keys. Without one, SSR must route OpenRouter through the server.

## Data safety

Get approval before changing these contracts. Back up before destructive replacement or migration.

- The selected sync backend owns users and workspaces via `AuthWorkspaceStore`. Direct providers use `AuthTokenBroker`. Resolve the active workspace DB per operation and guard account and workspace identity across async work and notifications.
- Keep one Dexie DB per workspace, atomic local writes and outbox capture, no remote echo, idempotent pushes and a single contiguous workspace cursor. Consult the sync guide before changing conflict resolution, ordering, tombstones, retention or file transfers.
- Preserve generation admission, cancellation, recovery and canonical history. Transport failures do not imply completion. Defer sync 429s using Retry-After without charging attempts.

## UI

Use Nuxt UI and semantic theme tokens. Use `v-theme` for DOM decoration and `useThemeOverrides()` for reactive props. Keep focus accessible. On phones, browsing keeps the keyboard down. Explicit typing actions may autofocus. Preserve desktop shortcuts.

Keep search bounded with substring fallback. Invalidate indexed edits even when row counts stay constant.

Follow `docs/releasing.md` and `docs/cloud-updates.md` for releases and deployments. Never publish or change live data as part of routine development.
