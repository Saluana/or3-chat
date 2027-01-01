# Cloud providers

The hardened sync engine requires qualified history-incarnation support.
The host pins SQLite 0.0.43 and Convex 0.0.34. Convex works in direct and gateway
modes after deploying its matching templates and initializing history. Earlier
Convex 0.0.26 remains unsupported; auth tokens alone do not enable startup.
See [Convex qualification and setup](/documentation/cloud/provider-convex#sync-qualification-and-history-setup)
and [saved-work recovery](/documentation/cloud/sync-layer#history-replacement-and-saved-work).

This guide covers how OR3 discovers provider packages, how to install them, and how the Clerk to Convex token bridge works.

Workspace Files/Trash requires matching host and provider admission contracts.
Sync requests advertise workspace-item `v1`; affected readers and writers that
omit it must receive an explicit update boundary. Native SQLite checks incoming
and canonical posts/projects in its write transaction. D1 does not advertise
this transactional capability. Convex direct and gateway clients require the
updated `sync.ts` and `workspaceItemCapability.ts` templates, deployed before
the updated runtime is used. Review scaffold conflicts using the provider's
documented update flow. Files is exposed only when the session permits workspace reads and the selected adapter advertises workspace-item `v1`. Local sandbox qualification covers updated Convex gateway and authenticated direct calls, native Convex storage, and Basic Auth with SQLite/filesystem storage. Runtime and template publication is a separate release step; existing installations require the matching provider updates.

Physical storage cleanup additionally requires the matching deletion-coordination contract and updated Convex schema/storage/sync/helper scaffold. Older backends fail closed. Filesystem cleanup remains disabled until cross-backend coordination exists; see [Object Storage Layer](/documentation/cloud/storage-layer).

For normal local or VPS operation, use the managed [`@or3/cloud`](/documentation/cloud/setup)
operator. For editable source or custom providers, use the
[Cloud Source Wizard](/documentation/cloud/or3-cloud-wizard).

Use the [Environment and Provider Settings Reference](/documentation/cloud/environment-reference)
as the complete env-var matrix. The provider pages below then add provider-
specific installation and operational details.

For an optional source installation, see [PostgreSQL and Supabase](/documentation/cloud/provider-supabase). The three roles share one optional package.

## Supported combinations

The managed distribution uses Basic Auth + SQLite + filesystem storage. The other combinations below are source deployments; installing packages does not make them options in the managed installer.

| Auth | Canonical workspace/sync backend | Object storage | Path |
|---|---|---|---|
| None | None | Browser only | Local-only/static |
| Basic Auth | SQLite | Filesystem | Managed or source |
| Clerk | SQLite | Filesystem | Source |
| Basic Auth | SQLite | S3-compatible | Source |
| Clerk | SQLite | S3-compatible | Source |
| Clerk | Convex | Convex | Source |
| Basic Auth | Convex | Convex | Source |
| Basic Auth | Convex | S3-compatible | Source |

These rows follow `shared/cloud/provider-compatibility.ts`. SQLite and Convex both register durable background-job providers; memory is process-local and loses jobs on restart. Background and limits stores are independently selected. D1 runtime support in the SQLite package does not implement every admin, Connect, or webhook store; do not assume the complete managed profile works on D1.

Auth needs the selected backend's workspace store even when sync transfer is disabled. Private workspace authority uses atomic, workspace-scoped settings: SQLite's `admin_workspace_settings` and Convex's private `host_settings` stay outside client sync. Legacy client `kv` values are not trusted as marketplace authority.

A provider switch does not copy identities, accounts, memberships, records, or files. Verify a migration against an isolated copy with backups before changing a live backend. See [configuration](/documentation/cloud/configure).

## Provider Model

OR3 core is local-first and can run with zero cloud providers installed.

- `SSR_AUTH_ENABLED=false`: intentional local-only mode; no cloud provider packages are required.
- Providers installed: cloud surfaces are enabled by `config.or3cloud.ts` provider IDs.
- Module loading is config-driven: provider IDs use their package contract or default to `or3-provider-<id>/nuxt`. Multiple roles in one package load a single module. Nuxt resolves the actual import entry, including scoped package names and exports. Missing required server providers stop configuration instead of disabling authentication.

Example mapping:

- `auth.provider = "clerk"` -> `or3-provider-clerk/nuxt`
- `auth.provider = "basic-auth"` -> `or3-provider-basic-auth/nuxt`
- `sync.provider = "convex"` -> `or3-provider-convex/nuxt`
- `sync.provider = "sqlite"` -> `or3-provider-sqlite/nuxt`
- `storage.provider = "convex"` -> `or3-provider-convex/nuxt`
- `storage.provider = "fs"` -> `or3-provider-fs/nuxt`
- `connect.provider = "sqlite"` -> `or3-provider-sqlite/nuxt`
- `connect.provider = "convex"` -> `or3-provider-convex/nuxt`

OR3 Connect defaults to the sync provider through
`OR3_CONNECT_PROVIDER`, so the standard SQLite deployment does not need a
separate cloud database. Relay selection is independent and configured with
`OR3_CONNECT_RELAY_PROVIDER`.

## Install Providers

The host requires Node.js 24.24.0 or newer on the 24.x line. Clerk, S3 and SQLite pin the same version for development and CI. Providers run in the host process. Updating an npm provider alone leaves Node and the container image unchanged.

For an editable source checkout, install only the packages selected by your configuration. Each provider page explains its credentials and persistent data paths:

```bash
bun add or3-provider-clerk
bun add or3-provider-convex
bun add or3-provider-basic-auth
bun add or3-provider-sqlite
bun add or3-provider-fs
bun add or3-provider-s3
```

### Local provider development

`bun run dev` (and its `dev:ssr` and `dev:offline` variants) automatically rebuilds available sibling
`or3-provider-*` repositories and use their built Nuxt modules for that dev
process. Each provider prints its version and resolved local path. Restart the
dev command after editing provider source to rebuild it.

A missing sibling or failed build prints a warning and uses the installed
package instead. A failed local build is never selected merely because an old
`dist/` exists. Keep provider dependencies installed in each sibling repository
(`bun install`) so its build can run.

Set `OR3_LOCAL_PROVIDERS=false` to test installed packages only. CI defaults to
installed packages; `OR3_LOCAL_PROVIDERS=true` explicitly enables local builds
there. Direct `nuxt dev` invocations do not perform this preparation: use the
wrapper commands above. Production builds always resolve installed packages.

The wrapper passes `OR3_DEV_PROVIDER_MODULES` internally to its Nuxt child; do
not persist that generated map in `.env`. No dependency pins, lockfiles or
installed packages are rewritten by local provider selection.

## Configure Providers

### Local-only (no providers required)

```bash
SSR_AUTH_ENABLED=false
```

### Clerk auth with sync transfer disabled

```bash
SSR_AUTH_ENABLED=true
AUTH_PROVIDER=clerk
OR3_SYNC_PROVIDER=sqlite
OR3_SYNC_ENABLED=false
OR3_STORAGE_ENABLED=false
NUXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_...
NUXT_CLERK_SECRET_KEY=sk_...
```

SQLite still provides the authentication workspace store in this example;
disabling sync transfer does not remove that dependency.

### Clerk + Convex (full cloud path)

```bash
SSR_AUTH_ENABLED=true
AUTH_PROVIDER=clerk
OR3_SYNC_ENABLED=true
OR3_SYNC_PROVIDER=convex
OR3_STORAGE_ENABLED=true
NUXT_PUBLIC_STORAGE_PROVIDER=convex
NUXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_...
NUXT_CLERK_SECRET_KEY=sk_...
VITE_CONVEX_URL=https://<deployment>.convex.cloud
```

Then run:

```bash
bun run type-check
```

### Default SSR stack (basic-auth + sqlite + fs)

```bash
SSR_AUTH_ENABLED=true
AUTH_PROVIDER=basic-auth
OR3_SYNC_ENABLED=true
OR3_SYNC_PROVIDER=sqlite
OR3_STORAGE_ENABLED=true
NUXT_PUBLIC_STORAGE_PROVIDER=fs
OR3_BASIC_AUTH_JWT_SECRET=replace-with-random-secret
OR3_BASIC_AUTH_BOOTSTRAP_EMAIL=admin@example.com
OR3_BASIC_AUTH_BOOTSTRAP_PASSWORD=replace-with-strong-password
OR3_SQLITE_DB_PATH=.data/or3-sync.sqlite
OR3_STORAGE_FS_ROOT=/srv/or3/.data/storage
OR3_STORAGE_FS_TOKEN_SECRET=replace-with-random-secret
```

Remote Connect is withheld from managed Cloud. Its [advanced source reference](/documentation/cloud/or3-connect) describes separate persistence, relay, and qualification requirements; the stack above does not enable it.

## Clerk to Convex Bridge

The bridge is token-broker based and split across provider packages:

1. `or3-provider-clerk` registers a client auth token broker in `runtime/plugins/auth-token-broker.client.ts`.
2. The same package registers a server `ProviderTokenBroker` in `runtime/server/plugins/register.ts`.
3. `or3-provider-convex` registers `runtime/plugins/convex-auth.client.ts`.
4. That plugin calls `useAuthTokenBroker().getProviderToken({ providerId: 'convex', template: 'convex' })`.
5. Convex client auth is set via `client.setAuth(getToken)`, and refreshed on session changes.

Result: Convex direct-mode clients and server gateway flows get provider tokens without hardcoding Clerk calls in core.

## Optional Provider Module List

The wizard writes data-only `or3.providers.generated.json`:

```json
{
  "schemaVersion": 1,
  "modules": ["or3-provider-basic-auth/nuxt", "or3-provider-sqlite/nuxt"]
}
```

The file can be absent or have an empty list: selected provider IDs still add their required modules. Scoped modules such as `@vendor/provider/nuxt` are supported. Put custom cloud modules in this list so static/offline mode can skip them without importing them. Ordinary extensions stay in the extension module list.

### Migrating the generated TypeScript file

Regenerate the list with the cloud source wizard, or copy the literal module IDs from `or3.providers.generated.ts` into the JSON shape above, preserving custom entries. Review the JSON before removing the old file. TypeScript metadata is never executed. An active cloud configuration with only the old file stops with migration instructions; if both exist, JSON wins and the old file is ignored with a warning. Invalid JSON is an error, not an empty provider list.

## Static Generation Boundary

`bun run generate:static` disables SSR auth and cloud provider module loading.
During that build, Nuxt does not read either generated-provider format, resolve
cloud providers, or add those modules to the build. Intentional offline mode also
skips provider discovery. Static generation with server authentication enabled
is rejected; use `bun run generate:static` for static output. This keeps
local-only static output independent from optional auth, database, and storage
runtime dependencies. Ordinary non-provider extension modules remain available.

## Troubleshooting

### Error: required provider entry cannot resolve

A requested server capability requires its actual module entry. A scope directory, sibling package, or package with a missing/unexported Nuxt entry does not count. Install or build the named provider and rebuild, or explicitly choose local-only operation with `bun run dev:offline`. Required module failures stop development and production configuration. Optional extension failures remain warnings.

Authentication also needs the selected sync backend's `AuthWorkspaceStore`, even when `OR3_CLOUD_SYNC_ENABLED=false` disables sync transfer. Install/configure that backend (including its connection URL when applicable). Strict server startup checks actual provider registrations independently of whether their module files resolved.

Configuration is normalized once for modules, feature decisions, and private/public runtime values. Public output includes only selected browser-safe fields; credentials and resolved local module paths stay private.

### Auth enabled but no auth provider package

- Set `SSR_AUTH_ENABLED=false` for local-only mode, or
- Install the selected auth provider package.

### Convex selected but sync/storage fail

- Confirm `VITE_CONVEX_URL` is set.
- Confirm `or3-provider-convex` is installed.
- Confirm `or3-provider-clerk` is installed when using Clerk auth with Convex token templates.

## Related

- [Clerk](/documentation/cloud/provider-clerk)
- [Convex](/documentation/cloud/provider-convex)
- [Basic Auth](/documentation/cloud/provider-basic-auth)
- [SQLite](/documentation/cloud/provider-sqlite)
- [Filesystem](/documentation/cloud/provider-fs)
- [S3-compatible storage](/documentation/cloud/provider-s3)
- [Operate and recover Cloud](/documentation/cloud/deployment-operations)
- [Configure OR3](/documentation/cloud/configure)
- [Configuration reference](/documentation/cloud/config-reference)
- [Accounts and access](/documentation/cloud/auth-system)
- [Sync internals](/documentation/cloud/sync-layer)
- [Storage internals](/documentation/cloud/storage-layer)

## Optional remembered-plugin secret storage

The separate [secret-store provider](/documentation/cloud/secret-store) supplies private Bun vault custody through a Node socket client. It does not replace auth/sync/storage providers or migrate their credentials. Configure its private runtime paths and dedicated service identity explicitly.
