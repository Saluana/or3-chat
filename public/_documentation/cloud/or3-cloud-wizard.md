# OR3 Cloud Source Wizard

> This is an advanced source-development path. Managed Cloud intentionally
> withholds remote Connect until its operator and staging proof are complete;
> use [Set up Cloud](/documentation/cloud/setup) for supported beginner routes.

This page documents the repository-local wizard for contributors and advanced
custom-provider deployments. Normal local or VPS installations should use the
managed `@or3/cloud` distribution documented in [Set up Cloud](/documentation/cloud/setup).

The custom source flow also supports [PostgreSQL and Supabase](/documentation/cloud/provider-supabase). The wizard requests the pinned npm version unless you have a local sibling checkout. Build that checkout first if present. Choose local or TLS connections independently. Blank PostgreSQL and Supabase connection modes use local loopback. A blank transfer mode uses the standard gateway. The managed Docker profiles exclude these roles. The review hides credentials, including the database URL.

## Quick Start

```bash
bun run setup
```

This runs `scripts/cli/or3-cloud.ts init`. In a terminal it opens the browser
wizard by default; `--ui` forces the browser wizard, `--cli` forces the
terminal wizard, and `--fast` runs a zero-question setup. Direct CLI usage:

```bash
bun run scripts/cli/or3-cloud.ts init
```

The source wizard is not the managed Cloud operator and does not perform image
based upgrades. It remains available through the application repository's
`or3-cloud` scripts.

If a save fails, the browser wizard keeps the form open and shows the problem beside the navigation controls. Retry with the same button. If you edit a field while the browser wizard is saving, it keeps your changes on the current step. Choose **Continue** again to save the revised values. For Supabase and PostgreSQL, **Continue** checks the visible fields before moving on. If a field needs correction, focus moves to the first invalid control so you can read its error and edit it. A connection test applies to the current step and values. After editing a field, run **Test Connection** again to check the new settings.

When the terminal wizard detects existing settings, choose **Update this existing setup** to keep the current provider selection. An explicit `--preset` or a switch to a different template overrides that selection.

Updating or resuming an existing setup reuses the instance invitation key across sign-in providers so pending codes and links stay valid. A new destination gets its own invitation key.

Changing the project folder or settings file reloads that destination’s settings and credentials. Choose the destination before editing provider details. The browser keeps the destination’s providers unless you explicitly change the template. If a save times out, the browser checks whether the wizard already saved that request. Retrying an unchanged destination step keeps the same request ID so the wizard can return the saved result without advancing twice.

Source updates leave your registration mode, automatic account provisioning, plugin ZIP installation and admin rebuild policies in the settings file. The managed Docker profile still sets its own closed defaults.

## What the Wizard Does

1. Creates a wizard session with defaults (recommended stack: `basic-auth + sqlite + fs`).
2. Starts with template selection. The project folder, settings file, package manager, deployment target and preview-only option sit in a collapsed **Advanced setup** section on the same step; opening it also adds the branding, theme, feature and provider steps. The template decides provider flow depth:
   - `personal-local`: browser-only use with no account, remote access, sync, or server storage.
   - `preset-local`: the recommended self-hosted stack with Basic Auth + SQLite + Filesystem (email-only when Advanced setup is closed).
   - legacy `preset-local-fast` sessions remain readable, but now collect the same real administrator identity as the recommended stack.
   - `preset-clerk-convex`: auto-applies Clerk + Convex + Convex and skips manual provider selection.
   - `custom`: keeps manual provider selection.
3. Collects provider-specific answers only for selected providers, including a
   SQLite runtime selector: existing local `better-sqlite3`, Bun, Turso/libSQL,
   or a preconfigured Cloudflare D1 binding.
4. Supports per-section advanced toggles with a global expert mode switch. When you update an existing setup, the wizard keeps non-default settings active across sections. It preserves custom logos, favicons, Connect record storage, relay settings and computer limits. It also keeps the limits backend, daily message cap, allowed origins and the requirement to supply a personal OpenRouter key. Review custom database paths, file roots and S3 endpoints before applying. Switching off a section’s advanced options restores its defaults.
5. Prompts only visible fields (conditional prompts respect prior answers).
   - Auto-generated secrets (JWT, bootstrap password, FS token, admin password) stay behind advanced options
   - Safe path defaults (`./.data/...` and `<instance>/.data/or3-storage`) stay behind advanced options
   - `themesToInstall` only when `themeInstallMode=install-selected`
   - limits detail fields only when `limitsEnabled=true`
   - `forwardedForHeader` only when `trustProxy=true`
6. Validates using:
   - field-level checks (paths, secrets, URLs, cross-field rules)
   - authoritative config builders (`buildOr3ConfigFromEnv`, `buildOr3CloudConfigFromEnv`)
7. Optionally configures account-bound remote agent computers:
   - persistence inherits the selected sync provider unless explicitly overridden
   - Cloudflare account and zone IDs are discovered from the hostname when omitted
   - encryption credentials and API tokens are kept out of persisted wizard sessions and reviews
8. Shows a redacted review screen with effective defaults for hidden advanced fields.
9. Applies config by:
   - updating target env file (`.env` by default) with non-destructive merge
   - creating timestamped backup files before write (unless disabled)
   - generating `or3.providers.generated.json` from selected providers only
   - saving first-run login credentials to a private `.or3-initial-credentials` file (mode `0600`)
10. Optionally sets Convex backend env vars for Clerk + Convex stacks.
11. Optionally runs deploy commands (`bun install`, then `bun run dev` or `bun run build`).

For managed installation use `npx @or3/cloud init --local` or the public-domain route in [Set up Cloud](/documentation/cloud/setup). Contributors start this checkout with `bun run dev` (or `npm run dev`). It reads `.env`, so the same command starts browser-only and authenticated setups.

Both wizard interfaces point to the same source-launch secret-store setup. The
first authenticated `bun run dev` prompts in the terminal for an automatic local
development vault, manual attachment to an existing service, or explicit instance
billing only. Run `bun run setup:secrets` beforehand when launching without a
terminal. If the browser wizard's background launch exits before it is ready,
it reports the failed start promptly and directs you to run the start command in
a terminal; it does not select or disable a secret store for you. Vault keys
are generated by the provider and never entered into the browser wizard. Existing `.env` secrets are not imported into the vault. See
[secret-store setup](/documentation/cloud/secret-store). Managed Cloud provisions
its separately isolated vault through the managed installer.

PostgreSQL limits require a PostgreSQL workspace database. Enabled rate limits can also select SQLite or Convex independently of the workspace backend. The wizard includes that provider's module, configuration, validation,
and install dependencies; Convex also gets its scaffold/deploy steps. Disabled
limits do not install an otherwise unused backend.

## Save your first-run login

The recommended self-hosted preset generates a password for the admin email
you enter. After either wizard saves settings, the target project contains
`.or3-initial-credentials` with the final login and admin dashboard credentials.
The file is readable only by its owner and excluded from Git and Docker build
contexts. Move the credentials to a password manager, then delete the file.
Dry runs create no credentials file.

The browser review shows the login after **Save Settings** and **Apply + Deploy**.
After local deployment, it keeps this screen open so you can save the password,
then use **Open OR3 in a new tab** to sign in. Keep the setup terminal open until
you have saved the login; press Ctrl+C there to close the wizard.
The browser wizard is a small server inside the `setup` process: a prebuilt page
plus the setup API, listening on `127.0.0.1` behind a per-launch token in the
printed link. The page is built on first use (a few seconds) into
`node_modules/.cache/or3-wizard-ui/` and rebuilt only when its sources change.
The wizard does not watch files, so writing the target's settings or installing
providers cannot restart it, and it creates no temporary copies. After a
browser-only deployment opens the app, the wizard stops by itself.

## Commands

### `or3-cloud init`

Interactive wizard flow.

Common flags:

- `--mode personal|self-hosted|custom` (chooses a preset; self-hosted matches `--preset recommended`)
- `--preset personal-local|recommended|legacy-clerk-convex`
- `--target dev|docker|configure`
- `--instance-dir <path>`
- `--env-file .env|.env.local`
- `--dry-run`
- `--cli` (force the terminal wizard; the default opens in your browser when a display is available)
- `--ui` / `--ui-port <port>` (open the browser wizard; `--no-open` skips auto-open)
- `--manual`
- `--fast` is an automation-only source command; self-hosted use requires `--admin-email <email>` and never invents a placeholder identity
- `--admin-password <password>` / `--admin-password-file <path>` (read an automation-managed password without putting it in command history)
- `--domain <hostname>` (public domain; sets Docker exposure to `public`)
- `--docker-exposure private|public`
- `--enable-install` (feature-flagged package install execution)
- `--strict` / `--no-backup`
- `--pm bun|npm` (also accepted as `--package-manager`)
- `--no-focused-prompts` (disable one-question-at-a-time terminal screens)

Navigation inside setup questions:

- `/back` moves to the previous visible question (or previous visible step at question boundaries)
- `/next` skips to the next visible question/step

Progress counters are dynamic:

- `Step X of Y` counts only currently visible steps
- `Question A of B` counts only currently visible fields in that step

### `or3-cloud validate`

Validates the current env file in-place.

```bash
bun run scripts/cli/or3-cloud.ts validate --env-file .env
```

### `or3-cloud doctor`

Extends `validate` with runtime health checks: provider packages installed,
generated providers file in sync, writable database and storage paths, port
availability, and Convex CLI checks. Exits with code 1 on hard failures.

```bash
bun run scripts/cli/or3-cloud.ts doctor --env-file .env
```

The `doctor` npm script (same as `bun run doctor`) runs it for the current
directory.

### `or3-cloud presets`

Preset management:

- `presets list`
- `presets save <name> [--session <id>]`
- `presets load <name>`
- `presets delete <name>`

Named presets reuse provider settings in the project folder and settings file you select. The wizard ignores paths to the source settings file saved by older versions. If a preset changes the Supabase API origin, enter the new project’s service role key before using Supabase Storage.

Secrets are excluded from preset storage by default. Wizard directories use owner-only permissions and persisted files use mode `0600`. The wizard locks each session during updates and uses a separate lock for presets. It replaces files by atomic rename and reuses in-memory credentials only for the matching session revision and settings file. Local development redirects occur only after the wizard server receives a successful OR3 health response. The readiness deadline aborts pending HTTP requests, and an early launcher exit cancels the readiness wait.

### `or3-cloud deploy`

Runs deploy for the last session (or specific `--session <id>`):

- local-dev: `bun install`, optional Convex scaffold init and `bunx convex dev`, `bun run dev`
- docker: `docker compose -f compose.yaml up --build -d --wait` (adds `-f compose.public.yaml` for public exposure) and probes the `/api/health?deep=true` endpoint
- configure-only: writes configuration and starts nothing
- prod-build: `bun install`, `bun run build` (then run `bun run preview`)

## Environment Variables Written

Disabling conversation sync stops transfers between devices. When accounts are
enabled, the selected sync provider still supplies the workspace store used by
sign-in and account provisioning. Its provider selection, runtime and connection
fields remain available, validated, installed and saved even with sync disabled.
For example, a custom SQLite workspace database path is preserved. Browser-only
mode with accounts and sync disabled does not activate this store.

The wizard writes canonical runtime env keys that OR3 already consumes:

- `SSR_AUTH_ENABLED` (master cloud switch)
- `AUTH_PROVIDER`
- `OR3_SYNC_ENABLED`
- `OR3_SYNC_PROVIDER`
- `OR3_SQLITE_DRIVER` plus the selected runtime's path, Turso credentials, or
  D1 binding
- `OR3_STORAGE_ENABLED`
- `NUXT_PUBLIC_STORAGE_PROVIDER`
- provider-specific keys (basic-auth / sqlite / fs / clerk / convex)
- `OR3_CONNECT_*` keys when remote agent computers are enabled
- admin dashboard keys (`OR3_ADMIN_USERNAME`, `OR3_ADMIN_PASSWORD`)

Compatibility aliases are also written for forward naming cleanup support:

- `OR3_AUTH_PROVIDER`
- `OR3_CLOUD_SYNC_ENABLED`
- `OR3_CLOUD_STORAGE_ENABLED`

For the authoritative config reference, see:

- [Configuration Reference](/documentation/cloud/config-reference)

## Installation Modes

Local-only:

- Accounts: disabled
- Remote access: disabled
- Server sync/storage: disabled

Recommended default:

- Auth: `basic-auth`
- Sync: `sqlite`
- Storage: `fs`
- Remote access: optional and disabled until selected

Legacy selectable preset:

- Auth: `clerk`
- Sync: `convex`
- Storage: `convex`

## Advanced Field Defaults (when skipped)

When advanced prompts are skipped for a section, the wizard applies these defaults:

- OR3 base: `themeInstallMode=use-existing`, `themesToInstall=blank,retro`, logo/favicon unset
- Auth: `basicAuthAccessTtlSeconds=900`, `basicAuthRefreshTtlSeconds=2592000`, `basicAuthDbPath=./.data/or3-basic-auth.sqlite`
- Sync: `sqlitePragmaJournalMode=WAL`, `sqlitePragmaSynchronous=NORMAL`, `sqliteAllowInMemory=false`, `sqliteStrict=false`, Convex self-hosted extras unset. SQLite runtime selection and its required connection values stay in the core flow.
- Storage: `fsUrlTtlSeconds=900`, `s3ForcePathStyle=false`, `s3UrlTtlSeconds=900`, checksum enforcement enabled, optional S3 extras unset. Leave `OR3_STORAGE_S3_REQUIRE_CHECKSUM` unset or set it to `true`; the S3 provider rejects `false`.
- AI/Limits/Security: `openrouterAllowUserOverride=true`, `openrouterRequireUserKey=false`, `requestsPerMinute=20`, `maxConversations=0`, `maxMessagesPerDay=0`, `forwardedForHeader=x-forwarded-for`, `strictConfig=false`
- OR3 Connect: persistence inherits sync, relay is `cloudflare`, maximum computers is `3`, and Cloudflare account/zone IDs are discovered when omitted

## Convex Backend Env Separation

When Clerk + Convex is selected, the wizard keeps Convex backend env separate from OR3 `.env`:

- OR3 env file: `VITE_CONVEX_URL`, app/runtime env
- Convex backend env (set via CLI):
  - `CLERK_ISSUER_URL`
  - `OR3_ADMIN_JWT_SECRET`

## Related

- [Configuration Reference](/documentation/cloud/config-reference)
- [Environment and Provider Settings Reference](/documentation/cloud/environment-reference)
- [Cloud Providers](/documentation/cloud/providers)
- [OR3 Cloud Config](/documentation/cloud/configure)
- [OR3 Connect](/documentation/cloud/or3-connect)
