# OR3 Environment and Provider Settings Reference

`OR3_CLOUD_WAITLIST_ENABLED=true` includes the optional [Cloud waitlist](/documentation/cloud/waitlist)
server extension in the build. It defaults to absent. Basic Auth, SSR and the
default lock-page adapter are required. Its live admin toggle defaults off and
is saved separately from this installation flag.

This is the deployment-oriented reference for environment variables consumed by
`or3-chat` and its first-party provider packages. It complements the typed
configuration reference:

- [Base configuration](/documentation/cloud/configure) documents `config.or3.ts`.
- [Cloud configuration](/documentation/cloud/configure) documents `config.or3cloud.ts`.
- [Configuration reference](/documentation/cloud/config-reference) explains the resolved config
  objects and validation rules.
- The provider pages document provider-specific installation and operations.

The tables below cover runtime and deployment settings. Test, benchmark,
release-pipeline, and browser-harness variables are intentionally excluded;
they are not application configuration.

To move a supported setting out of `.env`, look up its JSON field in the editor schema beside `or3.config.json`. The [configuration reference](/documentation/cloud/config-reference) walks through converting an upload limit from bytes to MiB.

## How environment values are resolved

- Put deployment values in `.env` (or `.env.local` for local development). Keep
  server-only secrets out of `NUXT_PUBLIC_*` variables.
- `OR3_AUTH_PROVIDER` is the canonical auth-provider key; `AUTH_PROVIDER` is a
  supported compatibility alias. When both are present, the `OR3_` key wins.
- `OR3_CLOUD_SYNC_ENABLED`/`OR3_SYNC_ENABLED` and
  `OR3_CLOUD_STORAGE_ENABLED`/`OR3_STORAGE_ENABLED` are compatibility pairs.
  The `OR3_CLOUD_*` value wins when both are present.
- Most base feature flags use “enabled unless exactly `false`”. Cloud gates and
  provider safety switches document their own semantics below.
- Comma-separated values are trimmed. JSON settings must contain valid JSON;
  invalid rate-limit JSON is ignored and falls back to defaults.
- `NODE_ENV=production` enables strict cloud/provider validation. Set
  `OR3_STRICT_CONFIG=true` to enable the same validation outside production.

## Runtime and cloud gates

| Variable | Default | Purpose |
|---|---:|---|
| `OR3_CONFIG_FILE` | `or3.config.json` in the working directory | Select the operator settings file in a source checkout. An explicitly selected file must exist. |
| `NODE_ENV` | host-defined | Selects production validation and secure cookies. |
| `SSR_AUTH_ENABLED` | `false` | Enables SSR auth and the dependent server cloud surfaces. |
| `OR3_AUTH_PROVIDER` / `AUTH_PROVIDER` | `clerk` | Auth provider ID (`basic-auth`, `clerk`, `supabase`, or a registered custom provider). |
| `OR3_CLOUD_SYNC_ENABLED` / `OR3_SYNC_ENABLED` | enabled when auth is enabled | Enables server sync. Set either key to `false` to disable it. |
| `NUXT_PUBLIC_SYNC_FAIR_LIMITS` | `false` | Set to `true` to limit authenticated gateway pulls and cursor receipts per installation under a shared per-account ceiling. Limits apply per gateway process. Explicit operation limits take precedence. Same-origin clients coalesce durable cursor receipts every eight seconds. |
| `OR3_SYNC_PROVIDER` | `convex` | Sync backend (`sqlite`, `convex`, `postgresql`, `firebase`, or a registered provider). |
| `OR3_CLOUD_STORAGE_ENABLED` / `OR3_STORAGE_ENABLED` | enabled when auth is enabled | Enables server storage. Set either key to `false` to disable it. |
| `NUXT_PUBLIC_STORAGE_PROVIDER` | `convex` | Storage backend (`fs`, `convex`, `s3`, `supabase`, or a registered provider). |
| `OR3_BILLING_TRIALS_ENABLED` | `true` | Set to `false` to stop new automatic hosted billing trials. Existing trials, paid access and support grants are unchanged. |
| `OR3_STRICT_CONFIG` | production-only | Enables strict configuration validation in non-production environments. |

Static builds (`bun run generate:static`) do not provide SSR auth, server
routes, or server provider storage. See [Cloud providers](/documentation/cloud/providers) for
the static/SSR boundary.

### Local source experiment

See [PostgreSQL and Supabase](/documentation/cloud/provider-supabase) for the local CLI mapping. PostgreSQL requires `OR3_POSTGRES_DATABASE_URL`. Auth and Storage share `OR3_SUPABASE_URL`. Auth adds `OR3_SUPABASE_ANON_KEY`. Storage adds `OR3_SUPABASE_SERVICE_ROLE_KEY` and `OR3_SUPABASE_BUCKET`. Keep all five settings server-side.

| Optional server setting | Default | Effect |
| --- | --- | --- |
| `OR3_POSTGRES_CONNECTION` | `local` | Select `tls` for certificate-verified PostgreSQL using a DNS name. |
| `OR3_SUPABASE_CONNECTION` | `local` | Select `tls` for an HTTPS API origin. |
| `OR3_SUPABASE_OAUTH_PROVIDERS` | unset | Comma-separated `google` and/or `github` after configuring Supabase and the callback allowlist. |
| `OR3_SUPABASE_STORAGE_TRANSFERS` | `standard` | Select `direct` for signed staging and attachment transfers where eligible. |
| `OR3_POSTGRESQL_LISTEN` | enabled except port 6543 | Set to `false` to use polling for transaction poolers. |
| `OR3_ACCOUNT_DELETION_DEDICATED_SUPABASE` | disabled | Attest to a dedicated Supabase Auth authority for the qualified SQLite and versioned S3 erasure service only. |

### Nuxt and prebuilt-container compatibility names

Source deployments should use the canonical names in the tables below. The
prebuilt image's entrypoint translates those values to Nuxt runtime-config
names; an explicitly supplied `NUXT_*` value wins. These names are useful when
running a prebuilt image directly, but are not required for the wizard:

| Compatibility variable | Canonical value |
|---|---|
| `NUXT_AUTH_ENABLED`, `NUXT_PUBLIC_SSR_AUTH_ENABLED` | `SSR_AUTH_ENABLED` |
| `NUXT_AUTH_PROVIDER`, `NUXT_PUBLIC_AUTH_PROVIDER` | `OR3_AUTH_PROVIDER` / `AUTH_PROVIDER` |
| `NUXT_PUBLIC_GUEST_ACCESS_ENABLED` | `OR3_GUEST_ACCESS_ENABLED` |
| `NUXT_AUTH_OFFLINE_WORKSPACE_ACCESS` | `OR3_OFFLINE_WORKSPACE_ACCESS` |
| `NUXT_AUTH_AUTO_PROVISION`, `NUXT_AUTH_REGISTRATION_MODE`, `NUXT_AUTH_BOOTSTRAP_EMAIL`, `NUXT_AUTH_INVITE_TOKEN_SECRET`, `NUXT_AUTH_INVITE_TOKEN_TTL_SECONDS` | matching `OR3_AUTH_*` / Basic Auth settings |
| `NUXT_SYNC_ENABLED`, `NUXT_PUBLIC_SYNC_ENABLED` | `OR3_CLOUD_SYNC_ENABLED` / `OR3_SYNC_ENABLED` |
| `NUXT_SYNC_PROVIDER`, `NUXT_PUBLIC_SYNC_PROVIDER` | `OR3_SYNC_PROVIDER` |
| `NUXT_STORAGE_ENABLED`, `NUXT_PUBLIC_STORAGE_ENABLED` | `OR3_CLOUD_STORAGE_ENABLED` / `OR3_STORAGE_ENABLED` |
| `NUXT_STORAGE_PROVIDER`, `NUXT_PUBLIC_STORAGE_PROVIDER` | `NUXT_PUBLIC_STORAGE_PROVIDER` (or Docker-only `OR3_STORAGE_PROVIDER`) |
| `NUXT_ADMIN_AUTH_USERNAME`, `NUXT_ADMIN_AUTH_PASSWORD`, `NUXT_ADMIN_AUTH_JWT_SECRET`, `NUXT_ADMIN_AUTH_JWT_EXPIRY` | matching `OR3_ADMIN_*` settings |
| `NUXT_SECURITY_FORCE_HTTPS` | `OR3_FORCE_HTTPS` (middleware override) |
| `NUXT_SECURITY_PROXY_TRUST_PROXY` | `OR3_TRUST_PROXY` (managed Compose runtime bridge) |

Nuxt also supports runtime overrides such as `NUXT_OPENROUTER_BASE_URL`,
`NUXT_OPENROUTER_ALLOW_USER_OVERRIDE`, `NUXT_OPENROUTER_REQUIRE_USER_KEY`,
`NUXT_OPENROUTER_API_KEY`, and `NUXT_CLERK_SECRET_KEY`. Prefer the canonical
OR3/provider variables for source configuration so the resolver, wizard, and
doctor see the same values.

Source builds and prebuilt images read server credentials when the server
starts. Supply the admin password and signing keys, instance AI keys, Convex
admin key, Connect credentials, and encryption keys in the deployment
environment. To run a Node build with the source checkout's environment file,
use `node --env-file=.env .output/server/index.mjs`. Restart the same build
to pick up credential changes. Hardcoded credential values in
`config.or3cloud.ts` are excluded from the generated server.

Server builds render every route, including `/`, `/documentation`, and
`/openrouter-callback`, on each request, so public runtime values such as
`NUXT_PUBLIC_OPEN_ROUTER_BASE_URL` apply identically whichever URL a session
starts on. Only static builds (`bun run generate:static`) prerender those routes
and bake public values in at build time. Server builds precache a neutral client shell (`/200.html`), bundled app
code, and the assets needed for local features. The service worker loads the
shell when the network cannot serve a navigation. Private workspace access
uses the browser's last verified scope and reconnects through the current
server session.

## Base application settings

These values are read by `config.or3.ts` and work in static and SSR builds.

| Variable | Default | Purpose |
|---|---:|---|
| `OR3_SITE_NAME` | `OR3` | Product name shown in the UI and metadata. |
| `OR3_SITE_DESCRIPTION` | empty | Metadata description. |
| `OR3_LOGO_URL` | empty | Logo URL/path. |
| `OR3_FAVICON_URL` | empty | Favicon URL/path. |
| `OR3_DEFAULT_THEME` | `blank` | Default theme ID. |
| `OR3_DISABLED_THEMES` | empty | Comma-separated theme IDs hidden from users. |
| `OR3_WORKFLOWS_ENABLED` | enabled | Workflows plugin enable switch. |
| `OR3_WORKFLOWS_EDITOR` | enabled | Workflows plugin editor option. |
| `OR3_WORKFLOWS_SLASH_COMMANDS` | enabled | Workflows plugin slash command option. |
| `OR3_WORKFLOWS_EXECUTION` | enabled | Workflows plugin execution option. |
| `OR3_DOCUMENTS_ENABLED` | enabled | Document editing. |
| `OR3_BACKUP_ENABLED` | enabled | Workspace backup UI. |
| `OR3_MENTIONS_ENABLED` | enabled | Mentions system. |
| `OR3_MENTIONS_DOCUMENTS` | enabled | Document mentions. |
| `OR3_MENTIONS_CONVERSATIONS` | enabled | Conversation mentions. |
| `OR3_DASHBOARD_ENABLED` | enabled | Dashboard UI. |
| `OR3_WORKSPACE_TABS_ENABLED` | enabled | Workspace tab/split UI. |
| `OR3_MAX_FILE_SIZE_BYTES` | `20 MiB` | Maximum local upload size. |
| `OR3_MAX_CLOUD_FILE_SIZE_BYTES` | `100 MiB` | Maximum cloud upload size. |
| `OR3_MAX_FILES_PER_MESSAGE` | `10` | Maximum attachments per message. |
| `OR3_LOCAL_STORAGE_QUOTA_MB` | unset | Browser storage warning threshold. |
| `OR3_DEFAULT_PANE_COUNT` | `1` | Initial pane count. |
| `OR3_MAX_PANES` | `4` | Maximum pane count. |
| `OR3_SIDEBAR_COLLAPSED` | `false` | Collapse the sidebar by default. |
| `OR3_TERMS_URL` | empty | Terms-of-service link. |
| `OR3_PRIVACY_URL` | empty | Privacy-policy link. |

## Auth policy and providers

### Auth policy

| Variable | Default | Purpose |
|---|---:|---|
| `OR3_GUEST_ACCESS_ENABLED` | `false` | Allow unauthenticated guest access where supported. |
| `OR3_OFFLINE_WORKSPACE_ACCESS` | `true` | Allow returning browsers to open local Cloud workspace copies offline. |
| `NUXT_PUBLIC_CLEAR_WORKSPACE_ON_LOGOUT` | `false` | Make clearing browser workspace data on sign-out the default for authenticated deployments. Explicit workspace choices take precedence. |
| `OR3_AUTH_AUTO_PROVISION` | `true` | Legacy registration switch. Prefer `OR3_AUTH_REGISTRATION_MODE` for new deployments. |
| `OR3_AUTH_REGISTRATION_MODE` | derived | Exactly `open`, `invite_only`, or `disabled`; an explicit invalid or empty value fails configuration. When unset, `OR3_AUTH_AUTO_PROVISION=false` maps to `disabled`, otherwise `open`. |
| `OR3_AUTH_INVITE_TOKEN_SECRET` | unset | HMAC secret required to create invitations and for `invite_only` registration. |
| `OR3_AUTH_INVITE_TOKEN_TTL_SECONDS` | `604800` | Default invite-token lifetime. |
| `OR3_SESSION_PROVISIONING_FAILURE` | `throw` | Session provisioning failure mode: `throw`, `unauthenticated`, or `service-unavailable`. |
| `OR3_AUTH_LOCK_PAGE_ENABLED` | `false` | Redirect signed-out shell visitors to `/welcome`. |
| `OR3_AUTH_LOCK_PAGE_ADAPTER` | `default` | Registered lock-page adapter ID. |

**Admin → Registration → Settings** saves **Open registration**, **Invite only**,
or **Registration closed** to `OR3_AUTH_REGISTRATION_MODE` in the server's `.env`.
Use **Apply saved settings and restart** through the supported lifecycle controller. The page retains saved/current state and verifies the effective policy after recovery. See [server restarts](/documentation/cloud/operations). Settings also shows invitation setup status. Invite only requires the
signing secret to be configured in the
running server before it can be saved. Deployment environment overrides can
take precedence over `.env` and must be updated by the operator if necessary.

**Admin → Registration → Invitations** remains available when registration is open, including
invitation history. The tab shows **Invites are optional** when the running
registration policy is `open`: new users can sign up without an invitation.
This notice does not appear for `invite_only` or `disabled` registration.

### Invite signing setup

If **Admin → Registration → Settings** shows **Invitations need one-time setup**,
set `OR3_AUTH_INVITE_TOKEN_SECRET` before choosing Invite only. The same guidance
appears in Invitations if creating an invite fails because setup is missing;
in that case, no invitation was created.

1. Generate a long, random secret locally. For an editable source checkout, run:

   ```bash
   bun -e 'import { randomBytes } from "node:crypto"; console.log(randomBytes(32).toString("hex"));'
   ```

2. Save the generated value as `OR3_AUTH_INVITE_TOKEN_SECRET` in the server
   environment. For source development, add or update that setting in the
   project's `.env` file. Keep it server-only; do not use a `NUXT_PUBLIC_*`
   variable or commit the value.
3. Restart OR3 so it loads the setting, then return to **Registration → Invitations** and
   select **Create invite** again.

Keep the same value across restarts and all instances of the deployment.
Changing it invalidates outstanding invitation links. The admin page displays
setup instructions, never the secret value.

Managed `@or3/cloud` installations normally generate this secret during setup.
If it is missing, run `doctor` from the deployment directory and follow
[Installation and operations](https://github.com/Saluana/or3-chat/blob/or3-cloud/docs/installation.md)
to repair the deployment configuration.

### Clerk (`or3-provider-clerk`)

| Variable | Required | Purpose |
|---|---:|---|
| `NUXT_PUBLIC_CLERK_PUBLISHABLE_KEY` | yes | Client-side Clerk publishable key. |
| `NUXT_CLERK_SECRET_KEY` | yes | Server-only Clerk secret key. |

Use `AUTH_PROVIDER=clerk` (or `OR3_AUTH_PROVIDER=clerk`) and install
`or3-provider-clerk`.

### Basic Auth (`or3-provider-basic-auth`)

| Variable | Default | Purpose |
|---|---:|---|
| `OR3_BASIC_AUTH_JWT_SECRET` | unset | Signing secret; required when Basic Auth is active. |
| `OR3_BASIC_AUTH_REFRESH_SECRET` | unset | Refresh-token signing secret; the wizard copies the JWT secret when no separate value is entered. |
| `OR3_BASIC_AUTH_ACCESS_TTL_SECONDS` | `900` | Access-token lifetime. |
| `OR3_BASIC_AUTH_REFRESH_TTL_SECONDS` | `2592000` | Refresh-token lifetime. |
| `OR3_BASIC_AUTH_ROTATION_GRACE_MS` | `30000` | Grace period for a just-rotated refresh token. |
| `OR3_BASIC_AUTH_DB_PATH` | `./.data/or3-basic-auth.sqlite` | Provider-owned account/session database. |
| `OR3_BASIC_AUTH_BOOTSTRAP_EMAIL` | unset | Initial administrator email. Set with the password. |
| `OR3_BASIC_AUTH_BOOTSTRAP_PASSWORD` | unset | Initial administrator password. Set with the email. |
| `OR3_BASIC_AUTH_ALLOW_INSECURE_DEV` | `false` | Non-production escape hatch for missing secrets; never use in production. |
| `OR3_BASIC_AUTH_RATE_LIMIT_BACKEND` | `sqlite` | Set to `memory` only for single-process development; it is unsafe for clustered deployments. |

Use `AUTH_PROVIDER=basic-auth` and install `or3-provider-basic-auth`. Strict
production validation requires both JWT and refresh secrets.

### Convex (`or3-provider-convex`)

| Variable | Scope | Purpose |
|---|---|---|
| `VITE_CONVEX_URL` | OR3 server/client | Convex deployment URL used by sync, storage, and Connect. |
| `CONVEX_DEPLOY_KEY` | Source startup | Deployment credential for automatic backend updates before `dev`, `dev:ssr`, or `preview`. Takes precedence over the self-hosted admin key for deployment and must target `VITE_CONVEX_URL`. |
| `CONVEX_SELF_HOSTED_ADMIN_KEY` | OR3 server | Server/deploy key used by internal Convex operations. |
| `CONVEX_SELF_HOSTED_URL` | Convex/self-hosted deployments | Self-hosted Convex URL when the backend requires it. OR3 still resolves the public URL from `VITE_CONVEX_URL`. |
| `VITE_CONVEX_SITE_URL` | Convex auth deployments | Optional Convex site URL written by the wizard for self-hosted/auth setups. |
| `OR3_CONVEX_ALLOW_INSECURE_HTTP` | `false` | Development-only opt-in for an `http://` Convex URL. HTTPS is required otherwise. |
| `CLERK_ISSUER_URL` | Convex backend | Clerk issuer URL consumed by `convex/auth.config.ts`. |
| `OR3_ADMIN_JWT_SECRET` | OR3 + Convex backend | Shared secret for the server-to-Convex admin bridge. |

`CLERK_ISSUER_URL` and the Convex-side `OR3_ADMIN_JWT_SECRET` are set with the
Convex CLI, not in the OR3 application `.env` when using the wizard.

## Sync providers

### SQLite (`or3-provider-sqlite`)

The existing `better-sqlite3` local-file path remains the default. Set
`OR3_SQLITE_DRIVER` only when selecting another runtime.

| Variable | Applies to | Default | Purpose |
|---|---|---:|---|
| `OR3_SQLITE_DRIVER` | all SQLite runtimes | `better-sqlite3` | `better-sqlite3`, `bun`, `turso`, or `d1`. |
| `OR3_SQLITE_DB_PATH` | local Node/Bun | unset outside tests | Persistent database path. Required unless ephemeral in-memory mode is explicitly allowed. |
| `OR3_SQLITE_PRAGMA_JOURNAL_MODE` | local Node/Bun | `WAL` | SQLite journal mode. |
| `OR3_SQLITE_PRAGMA_SYNCHRONOUS` | local Node/Bun | `NORMAL` | SQLite synchronous setting. |
| `OR3_SQLITE_ALLOW_IN_MEMORY` | local Node/Bun | `false` | Permit `:memory:` outside tests; data is lost on restart. |
| `OR3_SQLITE_STRICT` | local Node/Bun | `false` | Reject in-memory SQLite configuration. |
| `OR3_SQLITE_TURSO_URL` | Turso/libSQL | unset | Turso/libSQL database URL. |
| `OR3_SQLITE_TURSO_AUTH_TOKEN` | Turso/libSQL | unset | Server-only Turso auth token. |
| `OR3_SQLITE_D1_BINDING` | Cloudflare D1 | `DB` | Name of the D1 binding in the Worker environment. |

Turso adds the `libsql` dependency. Bun uses `bun:sqlite`; D1 uses the Worker
binding and must run in a Workers request context. See
[SQLite provider setup](/documentation/cloud/provider-sqlite) for runtime limitations.

## Storage providers

### Shared storage settings

| Variable | Default | Purpose |
|---|---:|---|
| `OR3_STORAGE_ALLOWED_MIME_TYPES` | built-in image/PDF/text/CSV/DOCX list | Comma-separated upload MIME allowlist. |
| `OR3_STORAGE_ALLOW_ANY_FILE_TYPE` | `true` | Accept MIME types outside the built-in allowlist as inert generic files. Set `false` to restrict uploads to the allowlist. |
| `OR3_STORAGE_WORKSPACE_QUOTA_BYTES` | unset | Per-workspace storage quota. |
| `OR3_STORAGE_GC_RETENTION_SECONDS` | `2592000` | Default retention window for storage GC. |
| `OR3_STORAGE_GC_COOLDOWN_MS` | `60000` | Minimum delay between manual GC runs. |

### Filesystem (`or3-provider-fs`)

| Variable | Default | Purpose |
|---|---:|---|
| `OR3_STORAGE_FS_ROOT` | unset | Absolute persistent storage root; required when `fs` is selected. |
| `OR3_STORAGE_FS_TOKEN_SECRET` | unset | Server-only signing secret; required, random and at least 32 characters. A shorter or placeholder value stops startup. |
| `OR3_STORAGE_FS_URL_TTL_SECONDS` | `900` | Presigned URL lifetime, from 1 to 3600 seconds. |

### S3-compatible (`or3-provider-s3`)

| Variable | Default | Purpose |
|---|---:|---|
| `OR3_STORAGE_S3_ENDPOINT` | provider default | S3-compatible endpoint; HTTPS is required unless the development override is set. |
| `OR3_STORAGE_S3_ALLOW_INSECURE_HTTP` | `false` | Development-only opt-in for an HTTP endpoint. |
| `OR3_STORAGE_S3_REGION` | unset | Required S3 region. |
| `OR3_STORAGE_S3_BUCKET` | unset | Required bucket name. |
| `OR3_STORAGE_S3_ACCESS_KEY_ID` | unset | Required server-only access key. |
| `OR3_STORAGE_S3_SECRET_ACCESS_KEY` | unset | Required server-only secret key. |
| `OR3_STORAGE_S3_SESSION_TOKEN` | unset | Optional temporary-credential session token. |
| `OR3_STORAGE_S3_FORCE_PATH_STYLE` | `false` | Use path-style addressing for MinIO and some compatible hosts. |
| `OR3_STORAGE_S3_KEY_PREFIX` | empty | Optional object-key prefix. |
| `OR3_STORAGE_S3_URL_TTL_SECONDS` | `900` | Presigned URL lifetime, from 1 to 3600 seconds. |
| `OR3_STORAGE_S3_REQUIRE_CHECKSUM` | enforced | Must be omitted or true; `false` is rejected because checksum enforcement is required. |

### Convex storage

Select `NUXT_PUBLIC_STORAGE_PROVIDER=convex` and provide the Convex settings
listed above. The S3 and filesystem variables are ignored when Convex storage
is selected.

## Embedded secret storage

The Mac app supplies these private settings for its local authenticated server. For a supervised Node server, see [Embedded SQLite on one host](/documentation/cloud/secret-store#embedded-sqlite-on-one-host) before initialization.

| Variable | Default | Purpose |
| --- | --- | --- |
| `NUXT_SECRETS_PROVIDER` | `or3-secrets` with authentication | Select `embedded` for local SQLite custody. |
| `NUXT_SECRETS_NAMESPACE` | `or3` | Stable namespace bound to the database and each credential. |
| `OR3_EMBEDDED_SECRETS_PATH` | unset | Absolute path to a separate private SQLite file outside public assets. |
| `OR3_SECRET_KEY` | unset | Server-only 32-byte random key in lowercase hex. Preserve separately from the database. |
| `OR3_EMBEDDED_SECRETS_INIT` | unset | Set to `true` for first creation only. Unset on later launches. |

## OpenRouter, limits, and background jobs

| Variable | Default | Purpose |
|---|---:|---|
| `OPENROUTER_API_KEY` | unset | Instance-managed OpenRouter key. |
| `OR3_OPENROUTER_BASE_URL` | `https://openrouter.ai/api/v1` | OpenRouter-compatible API base URL. |
| `OR3_OPENROUTER_ALLOW_USER_OVERRIDE` | `true` | Allow users to provide their own keys. |
| `OR3_OPENROUTER_REQUIRE_USER_KEY` | `false` | Require a user-provided key. |
| `OR3_OPENAI_API_KEY` | unset | Instance OpenAI key for direct `@openai/…` models in Cloud. A user's saved OpenAI key takes precedence. |
| `OR3_OPENAI_BASE_URL` | `https://api.openai.com/v1` | OpenAI Chat Completions base URL. |
| `OR3_LIMITS_ENABLED` | `true` | Enable core rate limits and quotas. |
| `OR3_REQUESTS_PER_MINUTE` | `20` | Per-user LLM request limit. |
| `OR3_MAX_CONVERSATIONS` | `0` | Conversation cap; `0` means unlimited. |
| `OR3_MAX_MESSAGES_PER_DAY` | `0` | Rolling 24-hour server request cap, including separate foreground tool requests. `0` means unlimited. |
| `OR3_LIMITS_STORAGE_PROVIDER` | `convex` when Convex sync is selected; otherwise `memory` | Backend for rate-limit counters. Choose `memory` for per-process counters, `convex` for Convex or `postgresql` with PostgreSQL workspaces. The older `postgres` and `redis` IDs still fail validation. |
| `OR3_RATE_LIMIT_OVERRIDES_JSON` | `{}` | JSON map of per-operation `{windowMs,maxRequests}` overrides. |
| `DISABLE_RATE_LIMIT` | unset | Development switch. Set to `1` to disable rate limiting. Admin login limits honor it always; sync push limits honor it only outside production. |
| `OR3_BACKGROUND_STREAMING_ENABLED` | `false` | Enable SSR background AI jobs. |
| `OR3_BACKGROUND_STREAMING_PROVIDER` | sync provider or `memory` | Background job state backend. `postgresql` requires enabled PostgreSQL sync. |
| `OR3_BACKGROUND_MAX_JOBS` | `20` | Global concurrent jobs. |
| `OR3_BACKGROUND_MAX_JOBS_PER_USER` | `5` | Per-user concurrent jobs. |
| `OR3_BACKGROUND_JOB_TIMEOUT` | `300` | Job timeout in seconds. |
| `OR3_BACKGROUND_ENCRYPTION_KEY` | none | Required runtime-only secret (at least 32 characters) for resumable job credentials. |

OpenRouter's browser PKCE flow has three optional public settings:

| Variable | Default | Purpose |
|---|---:|---|
| `NUXT_PUBLIC_OPENROUTER_REDIRECT_URI` | current origin + `/openrouter-callback` | Explicit callback URL for public HTTPS/tunnel deployments. |
| `NUXT_PUBLIC_OPENROUTER_CLIENT_ID` | empty | Registered OpenRouter OAuth client ID. |
| `NUXT_PUBLIC_OPENROUTER_AUTH_URL` | `https://openrouter.ai/auth` | OpenRouter-compatible authorization URL. |

These values are intentionally public. Do not put an OpenRouter API key in a
`NUXT_PUBLIC_*` variable.

## Security and webhooks

### HTTP/security

| Variable | Default | Purpose |
|---|---:|---|
| `OR3_ALLOWED_ORIGINS` | empty | Comma-separated CORS allowlist. |
| `OR3_FORCE_HTTPS` | true in production | Redirect HTTP requests to HTTPS. |
| `OR3_TRUST_PROXY` | `false` | Trust reverse-proxy headers; enable only behind a header-sanitizing proxy. |
| `OR3_FORWARDED_FOR_HEADER` | `x-forwarded-for` | Client-IP header (`x-forwarded-for` or `x-real-ip`). |

### Webhooks

Webhooks are enabled when auth is enabled unless explicitly disabled. The
encryption key is required before webhook creation.

| Variable | Default | Purpose |
|---|---:|---|
| `OR3_WEBHOOKS_ENABLED` | enabled with auth | Enable/disable webhook delivery. |
| `OR3_WEBHOOKS_ENCRYPTION_KEY` | falls back to admin JWT secret | Encrypt webhook signing secrets at rest. |
| `OR3_WEBHOOKS_MAX_PER_USER` | `20` | Webhook limit per user in each workspace. |
| `OR3_WEBHOOKS_ADMIN_MAX` | `50` | Admin webhook limit. |
| `OR3_WEBHOOKS_RATE_LIMIT_PER_MINUTE` | `120` | Delivery rate limit. |
| `OR3_WEBHOOKS_DELIVERY_TIMEOUT_MS` | `10000` | HTTP delivery timeout. |
| `OR3_WEBHOOKS_BLOCK_PRIVATE_IPS` | `true` | Block private, loopback, link-local, multicast, and reserved target addresses. Set to `false` only for intentional local development. |
| `OR3_WEBHOOKS_MAX_RETRY_HOURS` | `1` | Hours from enqueue to the delivery deadline, capped by log retention. |
| `OR3_WEBHOOKS_LOG_RETENTION_HOURS` | `72` | Hours to retain delivery logs and queued payloads. Cleanup runs hourly. Shorter retention limits retries and triggers a startup warning. |

## Admin, plugins, and persistent paths

### Admin dashboard and credentials

| Variable | Default | Purpose |
|---|---:|---|
| `OR3_ADMIN_USERNAME` | unset | Enables the deployment admin account when paired with a password. |
| `OR3_ADMIN_PASSWORD` | unset | Deployment admin password. |
| `OR3_ADMIN_JWT_SECRET` | generated in development | Admin JWT secret; set explicitly in production. |
| `OR3_ADMIN_JWT_EXPIRY` | `24h` | Admin session/JWT expiry. |
| `OR3_ADMIN_DELETED_WORKSPACE_RETENTION_DAYS` | unset | Retention for soft-deleted workspaces. |
| `OR3_ADMIN_BASE_PATH` | `/admin` | Admin route prefix. |
| `OR3_ADMIN_ALLOWED_HOSTS` | empty | Comma-separated admin host allowlist. |
| `OR3_ADMIN_ALLOW_RESTART` | `false` | Allow admin-triggered restart. |
| `OR3_ADMIN_ALLOW_REBUILD` | `false` | Legacy flag; dashboard live-output rebuilding is retired. |
| `OR3_ADMIN_REBUILD_COMMAND` | `bun run build` | Legacy value; never executed by the dashboard. |
| `OR3_ADMIN_DATA_DIR` | `.data` | Persistent location for admin credentials and generated JWT secret. |
| `OR3_SHUTDOWN_TIMEOUT_MS` | `15000` | Graceful-shutdown request-drain timeout. |

### Plugin/runtime controls

These are startup or deployment controls. Restart after changing them.

| Variable | Default | Purpose |
|---|---:|---|
| `OR3_DISABLE_NON_CORE_PLUGINS` | `false` | Safe mode that skips non-core plugin discovery/routes. |
| `OR3_PLUGIN_ZIP_INSTALL_ENABLED` | `true` | Enable ZIP extension installation. |
| `OR3_PLUGIN_RUNTIME_SHADOW_ENABLED` | `true` | Enable the read-only plugin runtime observer. |
| `OR3_PLUGIN_RUNTIME_V2_ENABLED` | `true` | Select the generation-safe plugin manager. |
| `OR3_PLUGIN_RUNTIME_V2_WORKSPACE_IDS` | empty | Comma-separated V2 workspace canary allowlist. |
| `OR3_PLUGIN_CONTRIBUTION_V2_SURFACES` | empty | Comma-separated migrated contribution surfaces. |
| `OR3_HOOK_ENGINE_V2_ENABLED` | `false` | Select Hook Runtime V2. |
| `OR3_PLUGIN_MODULE_LOADER_V2_ENABLED` | `false` | Enable immutable package candidate/promotion flow. |
| `OR3_PLUGIN_MODULE_LOADER_V2_WORKSPACE_IDS` | empty | V2 module-loader workspace canary allowlist. |
| `OR3_PLUGIN_ISOLATION_ENABLED` | `false` | Enable supported isolated plugin surfaces. |
| `OR3_ADMIN_EXTENSION_MAX_ZIP_BYTES` | `25 MiB` | Maximum uploaded extension archive size. |
| `OR3_ADMIN_EXTENSION_MAX_FILES` | `2000` | Maximum files in an extension archive. |
| `OR3_ADMIN_EXTENSION_MAX_TOTAL_BYTES` | `200 MiB` | Maximum unpacked extension size. |
| `OR3_ADMIN_EXTENSION_ALLOWED_EXTENSIONS` | built-in list | Comma-separated extension suffix allowlist. |
| `OR3_EXTENSIONS_ROOT` | `./extensions` | Persistent root for installed extensions. |

## OR3 Connect (advanced/self-hosted)

Managed Cloud currently withholds the remote Connect capability. These values
are for explicitly configured source/self-hosted deployments.

| Variable | Default | Purpose |
|---|---:|---|
| `OR3_CONNECT_ENABLED` | `false` | Enable remote-computer persistence and relay integration. |
| `OR3_CONNECT_PROVIDER` | sync provider | Persistence provider (`sqlite`, `convex`, or `postgresql` with PostgreSQL workspaces). |
| `OR3_CONNECT_RELAY_PROVIDER` | `cloudflare` | Relay provider. |
| `OR3_CONNECT_PUBLIC_URL` | unset | HTTPS URL the connecting computer can open. |
| `OR3_CONNECT_ENCRYPTION_KEY` | unset | At least 32 random characters; encrypts Connect credentials. |
| `OR3_CONNECT_MAX_COMPUTERS` | `3` | Per-account connected-computer limit. |
| `OR3_CONNECT_CLOUDFLARE_ACCOUNT_ID` | discovered | Optional Cloudflare account ID. |
| `OR3_CONNECT_CLOUDFLARE_ZONE_ID` | discovered | Optional Cloudflare zone ID. |
| `OR3_CONNECT_CLOUDFLARE_API_TOKEN` | unset | Server-only Tunnel/DNS API token. |
| `OR3_CONNECT_HOSTNAME_SUFFIX` | discovered | Hostname suffix used for per-computer tunnels. |
| `OR3_CONNECT_CLOUDFLARE_VALIDATION_ATTESTATION` | unset | Signed wizard verification result for Cloudflare permissions. |

See [OR3 Connect](/documentation/cloud/or3-connect) before enabling this feature.

## Linked devices (experimental)

You don't need these for [Link your device](/documentation/guides/experimental-linked-devices#set-up-a-relay). Set the relay up in the admin area, under **Features**. Values here win over what was set up there, and the admin area then only shows them. Without either, linking is not offered.

| Variable | Set on | Default | Purpose |
|---|---|---:|---|
| `NUXT_AGENT_RELAY_TOKEN` | OR3 server | unset | Secret your relay sends when it asks whether to admit a connection. At least 32 characters. Used only together with `NUXT_PUBLIC_AGENT_RELAY_URL`. Set it when the server starts, not at build time. |
| `NUXT_PUBLIC_AGENT_RELAY_URL` | OR3 server | unset | Address of your relay, such as `https://relay.example.com/`, that browsers and the Mac app use. The word `development` uses the free public relays of the iroh project, for trying things out with made-up data only. |
| `OR3_AGENT_RELAY_URL` | The computer running the agents | unset | The same relay address, or `development`, for the terminal connector. The Mac app learns the relay from its server and needs nothing here. |

The Content Security Policy allows the relay by itself. A web server of your own that sets another policy must add `https://relay.example.com wss://relay.example.com` to `connect-src`.

The relay holds the same secret as `OR3_AGENT_RELAY_TOKEN` in its own `.env`. Link offers wait in the server's memory, so run one OR3 server process.

## Cloud agents (trial)

Agents can return files in the same `inbox_reply` call as their answer. Pass the original `requestId`, a Markdown `text` string (empty for files alone) and optional `attachments`. Each file has a safe `name`, optional `mimeType` and exactly one of `text` (UTF-8) or `dataBase64` (standard padded base64, without a data URL prefix). For example, use `"attachments": [{"name":"results.csv","text":"item,count\napples,3"}]`. Keep binary files within the calling client’s limits. Send up to four files and 2 MiB decoded in total. Allow up to 3 MiB of JSON for authenticated MCP reply requests at your proxy. Send the files together with the first answer. Retrying the same answer returns its receipt. Changing it after sending is refused.

The owner app requests `x-or3-reply-files: 1` to receive `reply.attachments` descriptors. File bytes load from the signed-in turn route using its client ID and `?attachment=reply-0` for the first reply file. These copies follow the conversation’s retention and deletion settings. The server can read them. Keep request bodies out of logs. Large replies on Convex require the [matching inbox templates](/documentation/cloud/provider-convex#cloud-agent-inboxes).

For one-time downloads, forward GET and HEAD on `/api/mcp/attachments/<token>` at the MCP origin. Exclude this route from access logs, caches and URL analytics. Preserve Range, If-Range, ETag, Content-Range and Content-Disposition. HEAD and requests marked as previews or prefetches do not consume a link. A scanner that performs an ordinary GET can consume it. After a broken transfer detected by OR3, a client can resume once within 60 seconds using `Range: bytes=<offset>-` and the original ETag in If-Range. Otherwise request a fresh link. Audit events record the grant, operation and outcome without the link or file data.

For an isolated ChatGPT Dot trial, enable MCP, Dot and dispatch together. Use a dedicated HTTPS origin and the exact OAuth redirect below. Keep the plugin private. Any conversation that can use the installed plugin may act on the connected inbox. For a Muse trial, set `OR3_MCP_ENABLED=true` and `OR3_MCP_MUSE_ENABLED=true`. Muse can run alone or alongside Dot. It uses public client ID `or3-muse`, the fixed redirect `https://agent.meta.ai/api/hatch/oauth/callback` and the inbox read and reply scopes. Muse alone needs neither the Dot client settings nor dispatch. It checks on request or through an opt-in hook.

For Grok Bot, enable MCP and `OR3_MCP_GROK_ENABLED=true`. Use public client ID `or3-grok`, no secret, S256 PKCE and the exact callback `https://www.cursor.com/agents/mcp/oauth/callback`. Grok can run alone or alongside Muse and Dot. Grok can check on demand or poll from a Grok Bot routine. Neither mode needs dispatch, a webhook key or a Muse signal. Keep the public origin, database, encryption key and signing keys stable across restarts. Access tokens last 15 minutes. Successful refresh rotates the token and extends inbox access for 30 days.

For automatic Muse replies, forward GET requests to `/api/mcp?muse-signal=<32 lowercase hex digits>` on the configured public origin. Also accept the exact suffix `&backup=1` for optional 15-minute backup checks. These return immediately without marking the primary hook online. Preserve the query, disable caching and allow at least 100 seconds upstream. The unauthenticated response reveals only an opaque marker for a waiting message, 204 after 90 idle seconds (immediate for backups) or 410 for an invalidated channel. Keep query strings out of logs. The hook needs no credentials. Only the authenticated MCP tools can read and reply. Muse access tokens last 15 minutes. Rotating the refresh token renews the connection for 30 days. Neither polling nor a one-time download extends access.

Keep one primary poll in flight, with five seconds between requests. Each process accepts at most two primary requests and one independent backup per inbox within a shared limit of 256. Primary contact expires after three minutes. The optional five-minute schedule adds two clock checks between backups. These run inside Muse and do not call OR3.

The primary marker rotates after three and six minutes unread. The backup marker stays stable across these rotations so it can confirm the same waiting request after 60 seconds. For automatic replies, `inbox_read` claims a message once per eligible pickup. A fetched request becomes eligible after five minutes without a reply, with two automatic retries measured from actual pickups. A recorded tool call suppresses automatic and owner retries to prevent repeated actions. Polls never consume a pickup. Look for `muse_pickup` in the audit log and `muse_primary` or `muse_backup` for concurrency rejections.

Clients sending `x-or3-muse-recovery: 1` receive optional `museRecovery` on current turn pages for delayed requests, even when the cursor has no new turns. A signed-in owner can POST an empty JSON object to `/api/agents/cloud/:id/turns/:requestId/retry` only when `stalled` is true and the hook is enabled. The operation signals the same request, preserves its read time and rejects early or duplicate retries. See [Muse setup and recovery](/documentation/guides/experimental-agent-chat#muse).

Allow at least 30 seconds for MCP POST responses. An opted-in Muse `inbox_reply` with `waitForNext=true` saves the reply immediately and can hold the response for 22 seconds. It rechecks access before returning a queued follow-up. Keep signal and MCP requests on the same process for immediate delivery. On SQLite, first retrieval timestamps require migration 041.

Optional [agent tools](/documentation/guides/experimental-agent-chat#choose-agent-tools) require an active inbox with tool support (migration 042 on SQLite). Keep the owner routes under `/api/agents/cloud` private to the signed-in app. The new client opts into the extra fields with `x-or3-agent-tools: 1`. Older clients can still chat.

The MCP endpoint uses the existing inbox identity. A workspace editor or owner must separately grant each tool to the connection. Refresh cached tool lists for `or3_list_tools`, `or3_call_tool` and `or3_tool_result`. The service never needs direct access to a browser’s plugin runtime.

Use a stable HTTPS origin. Verify both discovery GETs and server-to-server POSTs to `/api/mcp-issuer/token` and `/api/mcp`. If Muse reports 403 but no POST appears in the OR3 gateway logs, check with the hosting and connector providers. Log status and path only. Never log authorization headers, query strings or request bodies.

They also need sign-in, a sync provider with inbox support (SQLite or a [compatible Convex deployment](/documentation/cloud/provider-convex#cloud-agent-inboxes)), the [secret store](/documentation/cloud/secret-store) and **Agents** turned on for the instance. If something is missing, **Add agent** says so or doesn’t list them.

**Local Dot, Muse, Grok and inbox tests** use the installed SQLite provider, both directly and through an asynchronous test adapter. Version `0.0.43` includes the inbox, read receipts, tool permissions and Muse recovery. Run `bun run test server/mcp` after installing dependencies.

For provider development only, set `OR3_PROJECT_SQLITE_SOURCE` to the path of a matching provider checkout and run `bun run build` there before running the tests. Use an authenticated SQLite sync profile with `OR3_SQLITE_DRIVER=better-sqlite3` and a disposable database. With the same variable, `bun run dev` rebuilds the local provider and `bun run build --inbox-sqlite` selects it for an SSR qualification build. Ordinary builds keep the installed package. Never open the migrated database with the older provider.

The built-in client requests `x-or3-inbox-version: 2` for chat revisions and separate backup timestamps. Cancel an unfinished setup with `DELETE /api/agents/cloud/:id/setup`. Once active, disconnect it first. Version 2 is required to disconnect or delete history because older clients also used disconnect to cancel setup. Refresh older tabs before managing connections.

| Variable | Default | Purpose |
|---|---:|---|
| `OR3_MCP_ENABLED` | off | `true` turns on the connection address and its sign-in. |
| `OR3_MCP_GROK_ENABLED` | off | `true` offers Grok Bot with on-demand checks and optional polling in Grok. |
| `OR3_MCP_MUSE_ENABLED` | off | `true` offers Muse as a private inbox with optional automatic replies. |
| `OR3_MCP_DOT_ENABLED` | off | `true` enables ChatGPT OAuth and MCP Events. |
| `OR3_MCP_DISPATCH` | off | `true` lets OR3 notify the subscribed Dot or test routine when a message arrives. Turn it off to stop all calls. Messages are kept. |
| `OR3_MCP_ORIGIN` | unset | Public `https://` address of this server, without a path. |
| `OR3_MCP_CLIENT_ID` | unset | Required public client ID for manual setup if ChatGPT cannot use automatic client discovery. |
| `OR3_MCP_REDIRECT_URI` | unset | For Dot use `https://chatgpt.com/connector_platform_oauth_redirect` exactly. |
| `OR3_MCP_KEY` | unset | Secret. 32 random bytes in base64url. Encrypts sign-in records and event subscriptions. |
| `OR3_MCP_JWKS` | unset | Secret. JSON set with the private signing key. |
| `OR3_MCP_ROUTINE_HOST` | unset | The only host whose routines OR3 may call. Without it, no routine can be saved. |
| `OR3_MCP_RETENTION_DAYS` | keep | Whole days to keep old messages. Unset keeps them until the owner deletes them. |

Use a stable public client ID such as `or3-dot` and a private RSA signing key in JWKS format. The trial uses OAuth authorization code with S256 PKCE. Serve `/api/mcp`, `/api/mcp-issuer/*` and both OAuth discovery paths under `/.well-known/`. Preserve the public host. Allow outbound HTTPS to ChatGPT’s [client metadata document](https://chatgpt.com/oauth/client.json) for automatic setup (CIMD), and for callback verification and delivery. OR3 accepts only that document URL and the configured callback. The signed-in owner approves one new chat in the selected workspace. Callback data contains a request ID only. Subscription refresh is hourly or sooner, within a 24-hour grant. Disabling dispatch pauses deliveries. Disconnect in OR3 to revoke the grant.

Keep both secrets in the server’s environment, never in the browser or a log. What a person sees is in the [agent guide](/documentation/guides/experimental-agent-chat#cloud-agents).

## Wizard and operator tooling

| Variable | Scope | Purpose |
|---|---|---|
| `OR3_CLOUD_WIZARD_HOME` | source wizard CLI | Overrides the home directory used for wizard sessions/presets. |
| `OR3_WIZARD_ENABLE_INSTALL` | source wizard CLI | Set to `1` to allow the wizard to execute dependency installation. |

The wizard writes only selected provider settings, removes stale values from
the selected provider family, redacts secrets in reviews, and preserves the
existing `better-sqlite3` default. See [OR3 Cloud Wizard](/documentation/cloud/or3-cloud-wizard).

## Managed `@or3/cloud` deployment metadata

The managed operator stores these values in its deployment directory. They are
operator-managed metadata, not application provider settings; prefer the
`npx @or3/cloud` commands over editing them by hand.

| Variable | Purpose |
|---|---|
| `OR3_VERSION` | Exact OR3 release recorded for the deployment. |
| `OR3_IMAGE` | Immutable container image selected for that release. |
| `OR3_COMPOSE_PROJECT` | Docker Compose project name. |
| `OR3_VOLUME_NAME` | Named volume containing `/data` (auth, SQLite, and files). |
| `OR3_PORT` | Loopback host port; defaults to `3000`. |
| `OR3_PUBLIC_DOMAIN` | Public hostname used by the Caddy profile; local mode uses `localhost`. |
| `OR3_CADDY_DATA_VOLUME` | Caddy certificate/data volume in public mode. |
| `OR3_CADDY_CONFIG_VOLUME` | Caddy configuration volume in public mode. |

`OR3_CLOUD_SKIP_PULL=true` is a recovery/development override and should not
be used for ordinary updates. The managed profile deliberately fixes its
provider stack to Basic Auth + SQLite + filesystem; use the source wizard for
Clerk, Convex, S3, Turso, Bun, D1, or custom provider layouts.

## Common deployment profiles

### Basic Auth + SQLite + filesystem

```bash
SSR_AUTH_ENABLED=true
AUTH_PROVIDER=basic-auth
OR3_SYNC_ENABLED=true
OR3_SYNC_PROVIDER=sqlite
OR3_SQLITE_DB_PATH=/srv/or3/.data/or3-sync.sqlite
OR3_STORAGE_ENABLED=true
NUXT_PUBLIC_STORAGE_PROVIDER=fs
OR3_STORAGE_FS_ROOT=/srv/or3/.data/storage
OR3_STORAGE_FS_TOKEN_SECRET=replace-with-a-long-random-secret
OR3_BASIC_AUTH_JWT_SECRET=replace-with-a-long-random-secret
OR3_BASIC_AUTH_REFRESH_SECRET=replace-with-a-different-long-random-secret
OR3_BASIC_AUTH_BOOTSTRAP_EMAIL=admin@example.com
OR3_BASIC_AUTH_BOOTSTRAP_PASSWORD=replace-with-a-strong-password
```

### Clerk + Convex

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
CONVEX_SELF_HOSTED_ADMIN_KEY=...
```

### Turso SQLite

```bash
SSR_AUTH_ENABLED=true
AUTH_PROVIDER=clerk
OR3_SYNC_ENABLED=true
OR3_SYNC_PROVIDER=sqlite
OR3_SQLITE_DRIVER=turso
OR3_SQLITE_TURSO_URL=libsql://your-database.turso.io
OR3_SQLITE_TURSO_AUTH_TOKEN=...
```

### Cloudflare D1

```bash
OR3_SQLITE_DRIVER=d1
OR3_SQLITE_D1_BINDING=DB
```

D1 also needs a Workers-compatible auth/storage combination and a Worker
binding named `DB` (or the name supplied in `OR3_SQLITE_D1_BINDING`).

## Secret handling checklist

- Never commit `.env`, `.env.local`, provider tokens, or generated admin data.
- Keep `NUXT_PUBLIC_*` values limited to values intended for the browser.
- Use separate secrets for auth, admin, webhooks, storage, and Connect where
  practical.
- Restart after changing startup-only provider or plugin settings.
