# Configuration Reference

Edit `or3.config.json` beside the deployment’s `.env`, or in the repository root for source development. The file uses strict JSON. Only `schemaVersion` is required. The adjacent `or3.config.schema.json` gives editors completion, units, accepted values, and the corresponding environment variable where one exists.

## Change upload and chat limits

This example allows 40 MiB local originals, seeds a 200 MiB Cloud workspace upload limit, accepts 16 files per message, and sends up to 8 images across the model request.

```json
{
  "$schema": "./or3.config.schema.json",
  "schemaVersion": 1,
  "files": {
    "uploads": {
      "localMaxMiB": 40,
      "cloudMaxMiB": 200
    }
  },
  "chat": {
    "attachments": {
      "maxFilesPerMessage": 16,
      "maxModelImagesPerRequest": 8
    },
    "generation": {
      "maxRequestBodyMiB": 256
    }
  }
}
```

| When you hit a limit | What controls it |
| --- | --- |
| A file is refused when attaching it | `files.uploads.localMaxMiB` defaults to 20 and supports up to 50. Cloud defaults to 100 and supports up to 1024. A saved workspace upload policy takes precedence for that workspace. |
| Files attach successfully but only some images reach the model | `chat.attachments.maxModelImagesPerRequest` defaults to 5 across the request. `maxFilesPerMessage` defaults to 10 for a single message. |
| A request with a long history or inline files gets HTTP 413 | `chat.generation.maxRequestBodyMiB` defaults to 128 for the model proxy. Base64 expands file bytes by roughly a third. Upstream proxies and model providers can enforce their own limits. |
| A server without accounts answers a chat or media request with HTTP 503 or 408 | In-flight request bodies share three times `chat.generation.maxRequestBodyMiB` (384 MiB by default) until each reply finishes. One IP address can hold at most two thirds of that, so a single client cannot shut out the rest. Gzip requests count both their compressed and expanded bytes. A request that does not fit gets 503 with `Retry-After`. An upload that stalls for 30 seconds or takes more than 5 minutes gets 408. |
| A project document uploads but indexing is partial | `files.indexing` controls input size, extraction timeout, extracted text size and PDF pages. |
| A model runs out of context or truncates a reply | `chat.generation.defaultReplyMaxTokens` sets the requested allowance when unspecified. The selected model and route still govern available context and output. |
| A single saved reply reaches the storage limit | The sync format allows 224 KiB for canonical message output before metadata. This limit applies independently of the request body and token allowance. |

## Find a setting

| Section | Controls |
| --- | --- |
| `site`, `features` | Branding, legal links and feature availability |
| `workspaceDefaults` | Theme, panes, recent items, composer shortcuts and search result counts |
| `files`, `chat` | Upload and storage policies, indexing, transfers, attachments, draft recovery and generation limits |
| `ai` | Chat, document, fast-task and OpenRouter decision models, provider endpoints and timeouts |
| `documents`, `projects` | Revision retention, editor AI, autocomplete and project memory budgets |
| `quotas`, `backgroundJobs` | Request and usage quotas, per-operation rates, job concurrency and deadlines |
| `integrations`, `operations` | Connectors, webhooks, diagnostics, plugin archives and managed backup retention |

In a source checkout, `docs/reports/or3.config.example.json` shows a populated example. For the full list, open `or3.config.json` in a JSON Schema-aware editor and request completion inside any section. Hover over a key for its purpose, units, and environment override where one exists. KiB means 1,024 bytes and MiB means 1,048,576 bytes.

## Move an environment setting into JSON

For example, `OR3_MAX_FILE_SIZE_BYTES=41943040` corresponds to `files.uploads.localMaxMiB` set to `40`. Add the JSON value, then remove that variable from the deployment environment when you want the file to control it. An explicit legacy environment value wins over the corresponding JSON value. In a prebuilt container, an explicit Nuxt runtime override for that field also takes precedence.

Omit a key to inherit the application default. Use `null` only for fields that accept it, such as `chat.generation.maxToolRounds`. Keep API keys, signing keys, provider selection, database paths and deployment identity in their existing environment or vault.

## Apply and verify an edit

| Installation | When the change takes effect |
| --- | --- |
| Source development | Restart `bun run dev`, then refresh the browser tab. |
| Static export | Regenerate with `bun run generate:static` and publish the resulting output. |
| Source Docker Compose | Create `or3.config.json` first, then run `docker compose -f compose.yaml -f compose.config.yaml up -d --build`. Without the overlay, the regular Compose command still works with defaults and environment variables. |
| Source-built production server | Rebuild with `bun run build` and restart the server using the new output. |
| Managed Cloud with operator JSON support | Edit the file beside the deployment’s `.env`. Recreate the app container and refresh the browser tab. Recreating picks up edits from editors that replace a file by renaming it. The container user needs read access. |
| Managed CLI backup and deadline settings | The CLI reads the file when the operation starts. Updates preserve the operator file. Backups using the new asset inventory include it. |

To validate the operator file before restarting a **source checkout**, run this command from the repository root. It uses the same resolver as startup and prints a confirmation on success.

```sh
OR3_CONFIG_FILE=./or3.config.json bun -e 'import { resolveOperatorConfig } from "./shared/config/operator-config.mjs"; resolveOperatorConfig(process.cwd()); console.log("Operator configuration is valid")'
```

A source checkout can set `OR3_CONFIG_FILE` to another path. Invalid JSON, unsupported schema versions and unknown keys stop startup.

Managed backup and update commands validate operator settings before stopping OR3. Restore also checks the archived settings before changing the deployment. If either refuses invalid settings, correct the file or choose a valid backup.

If a valid edit appears to have no effect, check the matching environment variable first. For Cloud file size, check the saved workspace upload policy. For `ai.defaultModels.chat`, try a new chat without a saved model selection or workspace default. Saved Dashboard branding and feature settings apply to newly loaded pages, while generated PWA assets use the branding available at build time.

## Typed configuration and environment

Hosted Basic Auth deployments can opt into the [Cloud waitlist extension](/documentation/cloud/waitlist)
with `OR3_CLOUD_WAITLIST_ENABLED=true`. The extension adds its own database-backed
admin toggle and email list; ordinary installs retain the default email flow.

This page is the typed reference for the base and cloud configuration objects,
including defaults, validation, and how settings affect behavior. The complete
deployment environment-variable matrix is maintained separately below.

For a deployment-first list of every runtime and provider environment variable,
including SQLite runtimes, provider safety switches, webhooks, Connect, plugin
controls, and wizard tooling, see the [Environment and Provider Settings
Reference](/documentation/cloud/environment-reference).

OR3 has two configuration layers:

- `or3-config` (local-first): branding, feature toggles, client limits. Works in static + SSR.
- `or3-cloud-config` (SSR-only): auth, sync, storage, server limits, admin, background jobs.

---

## Where Settings Come From

The operator file and environment feed the existing typed configurations. Source integrations can extend `config.or3.ts` and `config.or3cloud.ts` through `defineOr3Config()` and `defineOr3CloudConfig()`. The Cloud resolver is in `server/admin/config/resolve-config.ts`.

### Boolean env semantics

Most feature flags use a "disable by setting false" pattern:

- If the env var is unset: default applies.
- If the env var is set to `false`: feature is disabled.
- If the env var is set to `true`: feature is enabled.

Exceptions:

- `SSR_AUTH_ENABLED` must be explicitly `true` to enable cloud features.
- `OR3_OPENROUTER_REQUIRE_USER_KEY` only enables when `true`.

### `or3-cloud-config.auth.lockPage`

- Type: `{ enabled?: boolean; adapter?: string }`
- Defaults:
  - `enabled: false`
  - `adapter: "default"`
- Env:
  - `OR3_AUTH_LOCK_PAGE_ENABLED`
  - `OR3_AUTH_LOCK_PAGE_ADAPTER`
- Purpose: Redirect protected shell routes to a public pre-auth page before `PageShell` initializes.
- Notes:
  - Ignored unless `SSR_AUTH_ENABLED=true`.
  - Applies only to protected shell routes: `/`, `/chat`, `/chat/[id]`, `/docs`, `/docs/[id]`, and `/connect`.
  - Access is checked on protected navigation, including between chats and documents. Recent successful checks are cached briefly.
  - Admin routes remain reachable.
  - Guest access bypasses the lock page when `auth.guestAccessEnabled=true`.
  - The lock page route is fixed at `/welcome`.
  - Session checks finish before redirecting, so refreshing a page with a valid authenticated session does not briefly display the lock page. Failed checks are not cached as successful validations; subsequent callers recheck the session. An expired Basic Auth access cookie can pass through `/welcome` while the browser recovers its session with the refresh cookie.
  - `adapter: "default"` displays the branded welcome layout with the active auth provider's registered lock page component, falling back to the generic auth controls. Desktop keeps an app preview and bird illustration over a rounded cloud-and-sky panel. Mobile uses a full sky scene and an overlapping curved sign-in card. Both layouts include a green headline accent and handwritten captions. The illustration and spacing adjust to screen height, with a side-by-side layout on short landscape screens. Each layout downloads only its own lightweight WebP background; the app preview downloads only at desktop sizes. The caption font is bundled locally, and dark mode uses a subdued sky and dark surfaces.
  - A registered explicit adapter owns the full page. Unknown custom adapter ids fall back to the branded layout with the generic auth controls.
  - Auth adapters mount on the client; the server renders the branded layout with a loading placeholder to avoid hydration mismatches.
  - Session failures show a retry state, including failures during client startup, and do not trigger logout cleanup. Authenticated accounts without workspace access see an explanation, their account controls, and a retry button instead of another sign-in form.
  - Successful sign-in redirects back to the original safe in-app destination via `?next=`, preserving its query and fragment. External destinations and paths back to `/welcome` (including query, fragment, and trailing-slash variants) fall back to `/`.

Example:

```ts
export const or3CloudConfig = defineOr3CloudConfig({
  auth: {
    enabled: true,
    provider: 'basic-auth',
    lockPage: {
      enabled: true,
      adapter: 'default',
    },
  },
});
```

Equivalent env:

```bash
SSR_AUTH_ENABLED=true
OR3_AUTH_PROVIDER=basic-auth
OR3_AUTH_LOCK_PAGE_ENABLED=true
OR3_AUTH_LOCK_PAGE_ADAPTER=default
```

---

## Base Config (`or3-config`)

Defined by `defineOr3Config()` in `utils/or3-config.ts`.

### `site`

Controls branding and basic identity.

#### Built-in app and PWA icons

Install icons use the authentic `public/logos/icon-logo-svg.svg` artwork on an opaque navy square with balanced padding. The OS applies its corner mask. Separate `app-icon-maskable-*.png` assets keep the complete logo inside the manifest's 40% radius safe circle; regular icons use `purpose: 'any'`. Safari uses the 180px `apple-touch-icon.png` configured in `nuxt.config.ts`.

Regenerate the PNGs and composed SVGs with `bun scripts/generate-app-icons.ts` after installing the project's Playwright Chromium browser. This leaves favicon and original logo assets unchanged. The canonical SVG currently embeds raster artwork, so larger exports do not add vector detail. Installed apps can retain cached icons; after an update reaches the browser, removing and re-adding its shortcut may be needed.

#### `site.name`

- Type: `string`
- Default: `"OR3"`
- Env: `OR3_SITE_NAME`
- Purpose: Primary product name shown in UI + metadata.
- How it’s used: sidebar title, dashboard title, PWA manifest.

#### `site.description`

- Type: `string`
- Default: `""`
- Env: `OR3_SITE_DESCRIPTION`
- Purpose: Meta description (SEO + PWA).

#### `site.logoUrl`

- Type: `string`
- Default: `""`
- Env: `OR3_LOGO_URL`
- Purpose: Logo image URL used in the UI.
- Notes: Use a stable absolute or public path. Leave empty to use built-in defaults.

#### `site.faviconUrl`

- Type: `string`
- Default: `""`
- Env: `OR3_FAVICON_URL`
- Purpose: Favicon URL.

#### `site.defaultTheme`

- Type: `string`
- Default: `"blank"`
- Env: `OR3_DEFAULT_THEME`
- Purpose: Default theme name for new users.
- Notes: Must match a theme available in the app.

#### `site.disabledThemes`

- Type: `string[]`
- Default: `[]`
- Env: `OR3_DISABLED_THEMES`
- Purpose: List of theme IDs that users cannot select.
- Notes: Comma-separated env value (e.g. `OR3_DISABLED_THEMES=retro,dark`). Disabled themes are hidden from the dashboard theme picker. Togglable from the admin panel.

### `features`

Feature toggles. All default to enabled.

#### `features.workflows.enabled`

- Type: `boolean`
- Default: `true`
- Env: `OR3_WORKFLOWS_ENABLED`
- Purpose: Enable the Workflows plugin. When off, its client registrations are skipped.
- How it’s used: disables editor, slash commands, model registry syncing, and execution when off. The other `OR3_WORKFLOWS_*` values remain plugin options.

#### `features.workflows.editor`

- Type: `boolean`
- Default: `true`
- Env: `OR3_WORKFLOWS_EDITOR`
- Purpose: Enables the Workflows plugin editor UI when the plugin is enabled.

#### `features.workflows.slashCommands`

- Type: `boolean`
- Default: `true`
- Env: `OR3_WORKFLOWS_SLASH_COMMANDS`
- Purpose: Enables the Workflows plugin slash commands when the plugin is enabled.

#### `features.workflows.execution`

- Type: `boolean`
- Default: `true`
- Env: `OR3_WORKFLOWS_EXECUTION`
- Purpose: Enables the Workflows plugin execution engine when the plugin is enabled.

#### `features.documents.enabled`

- Type: `boolean`
- Default: `true`
- Env: `OR3_DOCUMENTS_ENABLED`
- Purpose: Enables the documents feature.

#### `features.backup.enabled`

- Type: `boolean`
- Default: `true`
- Env: `OR3_BACKUP_ENABLED`
- Purpose: Enables workspace export/import.

#### `features.mentions.enabled`

- Type: `boolean`
- Default: `true`
- Env: `OR3_MENTIONS_ENABLED`
- Purpose: Master switch for @mentions.

#### `features.mentions.documents`

- Type: `boolean`
- Default: `true`
- Env: `OR3_MENTIONS_DOCUMENTS`
- Purpose: Allows mentioning documents.

#### `features.mentions.conversations`

- Type: `boolean`
- Default: `true`
- Env: `OR3_MENTIONS_CONVERSATIONS`
- Purpose: Allows mentioning conversations/threads.

#### `features.dashboard.enabled`

- Type: `boolean`
- Default: `true`
- Env: `OR3_DASHBOARD_ENABLED`
- Purpose: Enables the dashboard/settings UI.

#### `features.workspaceTabs.enabled`

- Type: `boolean`
- Default: `true`
- Env: `OR3_WORKSPACE_TABS_ENABLED`
- Purpose: Enables workspace tabs, split panes, and their command-palette actions.

### `limits`

Local limits enforced in the client.

#### `limits.maxFileSizeBytes`

- Type: `number`
- Default: `20 * 1024 * 1024` (20MB)
- Env: `OR3_MAX_FILE_SIZE_BYTES`
- Purpose: Max file size for local uploads.

#### `limits.maxCloudFileSizeBytes`

- Type: `number`
- Default: `100 * 1024 * 1024` (100MB)
- Env: `OR3_MAX_CLOUD_FILE_SIZE_BYTES`
- Purpose: Max file size for cloud uploads.
- Notes: Only meaningful when cloud storage is enabled.

#### `limits.maxFilesPerMessage`

- Type: `number`
- Default: `10`
- Env: `OR3_MAX_FILES_PER_MESSAGE`
- Purpose: Max attachments per chat message.

#### `limits.localStorageQuotaMB`

- Type: `number | null`
- Default: `null`
- Env: `OR3_LOCAL_STORAGE_QUOTA_MB`
- Purpose: Shows warnings when IndexedDB usage approaches this threshold.
- Notes: `null` disables warnings.

### `ui`

UI defaults.

#### `ui.defaultPaneCount`

- Type: `number`
- Default: `1`
- Env: `OR3_DEFAULT_PANE_COUNT`
- Purpose: Default panes for new users.
- Validation: must be an integer in `[1..4]`.

#### `ui.maxPanes`

- Type: `number`
- Default: `4`
- Env: `OR3_MAX_PANES`
- Purpose: Maximum panes allowed.
- Validation: must be an integer in `[1..8]`.

#### `ui.sidebarCollapsedByDefault`

- Type: `boolean`
- Default: `false`
- Env: `OR3_SIDEBAR_COLLAPSED`
- Purpose: Whether the sidebar starts collapsed.

### `extensions`

- Type: `Record<string, unknown>`
- Default: `{}`
- Purpose: Namespace for third-party plugin config.
- How to use:

```ts
export const or3Config = defineOr3Config({
  extensions: {
    myPlugin: {
      apiUrl: 'https://api.example.com',
      featureFlag: true,
    },
  },
});
```

### `legal`

#### `legal.termsUrl`

- Type: `string`
- Default: `""`
- Env: `OR3_TERMS_URL`
- Purpose: Terms of Service URL (footer link).

#### `legal.privacyUrl`

- Type: `string`
- Default: `""`
- Env: `OR3_PRIVACY_URL`
- Purpose: Privacy Policy URL (footer link).

---

## Cloud Config (`or3-cloud-config`)

Defined by `defineOr3CloudConfig()` in `utils/or3-cloud-config.ts`.

Important default behavior when using env:

- `SSR_AUTH_ENABLED=true` enables auth.
- When auth is enabled:
  - sync is enabled unless `OR3_SYNC_ENABLED=false`
  - storage is enabled unless `OR3_STORAGE_ENABLED=false`

### `auth`

#### `auth.enabled`

- Type: `boolean`
- Default: `false`
- Env: `SSR_AUTH_ENABLED`
- Purpose: Gates the SSR cloud stack (auth, sync, storage). Admin routes are a separate SSR surface enabled by credentials, not by this flag.

#### `auth.provider`

- Type: `'basic-auth' | 'clerk' | 'custom'`
- Default: `'clerk'`
- Env: `OR3_AUTH_PROVIDER` (or compatibility alias `AUTH_PROVIDER`)
- Purpose: Selects the SSR auth provider.

#### `auth.offlineWorkspaceAccess`

- Default `true`
- Environment variable `OR3_OFFLINE_WORKSPACE_ACCESS`
- Allows a returning browser to reopen the last verified Cloud workspace while disconnected. The device applies a policy update after its next successful session check.

#### `auth.guestAccessEnabled`

- Type: `boolean`
- Default: `false`
- Env: `OR3_GUEST_ACCESS_ENABLED`
- Purpose: Allows unauthenticated guest access where the active auth/provider policy supports it.

#### `auth.autoProvision`

- Type: `boolean`
- Default: `true`
- Env: `OR3_AUTH_AUTO_PROVISION`
- Purpose: Legacy first-session provisioning switch. Prefer `auth.registrationMode` for new deployments.

#### `auth.sessionProvisioningFailure`

- Type: `'throw' | 'unauthenticated' | 'service-unavailable'`
- Default: `'throw'`
- Env: `OR3_SESSION_PROVISIONING_FAILURE`
- Purpose: Controls how session resolution reports a provisioning failure.

#### `auth.registrationMode`

- Type: `'open' | 'invite_only' | 'disabled'`
- Default: derived from legacy `auth.autoProvision` (`open` when true, `disabled` when false)
- Env: `OR3_AUTH_REGISTRATION_MODE`
- Purpose: Controls first-time registration for unknown authenticated identities.
  - `open`: allow first-time provisioning
  - `invite_only`: require valid invite token. Opening an invite link
    (`/?invite=TOKEN`) stores a valid token in the HttpOnly `or3_invite_token`
    cookie until it expires, so a sign-up in the auth provider's own UI (for
    example Clerk) is admitted even after a redirect or in another tab. The
    cookie is cleared when the invite is accepted.
  - `disabled`: deny first-time provisioning

#### `auth.invite.tokenSecret`

- Type: `string | undefined`
- Default: `undefined`
- Env: `OR3_AUTH_INVITE_TOKEN_SECRET`
- Purpose: HMAC secret for invite tokens. Required for `auth.registrationMode='invite_only'`.

#### `auth.invite.tokenTtlSeconds`

- Type: `number`
- Default: `604800` (7 days)
- Env: `OR3_AUTH_INVITE_TOKEN_TTL_SECONDS`
- Purpose: Default TTL for generated workspace invite tokens.

#### `auth.clerk.publishableKey`

- Type: `string | undefined`
- Default: `undefined`
- Env: `NUXT_PUBLIC_CLERK_PUBLISHABLE_KEY`
- Purpose: Clerk client key.
- Required: yes when `auth.enabled=true` and provider is `clerk` (strict mode).

#### `auth.clerk.secretKey`

- Type: `string | undefined`
- Default: `undefined`
- Env: `NUXT_CLERK_SECRET_KEY`
- Purpose: Clerk server key.
- Required: yes when `auth.enabled=true` and provider is `clerk` (strict mode).

### `sync`

#### `sync.enabled`

- Type: `boolean`
- Default: `false`
- Env: `OR3_SYNC_ENABLED`
- Purpose: Enables cross-device sync.

#### `sync.provider`

- Type: `'sqlite' | 'convex' | 'firebase' | 'custom'`
- Default: `'convex'`
- Env: `OR3_SYNC_PROVIDER`
- Purpose: Selects backend implementation.

#### `sync.convex.url`

- Type: `string | undefined`
- Default: `undefined`
- Env: `VITE_CONVEX_URL`
- Purpose: Convex deployment URL.
- Required: yes when `sync.enabled=true` and provider is `convex` (strict mode).

#### `sync.convex.adminKey`

- Type: `string | undefined`
- Default: `undefined`
- Env: `CONVEX_SELF_HOSTED_ADMIN_KEY`
- Purpose: Server-side Convex admin key for super admin dashboard access without a user auth session.
- Notes: Only used on the server. Keep this secret.
  - How to get it:
    - Convex Cloud: Convex Dashboard → deployment → Settings → URL & Deploy Key → copy deploy key.
    - Self-hosted: use your backend’s generated admin key (docker: `docker compose exec backend ./generate_admin_key.sh`).
    - Local anonymous dev: see `~/.convex/anonymous-convex-backend-state/`.

#### Convex Auth (Clerk) Environment

Convex validates Clerk JWTs via `convex/auth.config.ts` generated by the Convex provider scaffold (see [Convex setup](/documentation/cloud/provider-convex)). Set:

- `CLERK_ISSUER_URL` (required when using Clerk): Issuer URL from your Clerk JWT template.

These are consumed by Convex (not OR3 runtime config), but they are required for the Convex backend to accept auth tokens.

Set them using Convex CLI:

```
bunx convex env set CLERK_ISSUER_URL=<your-clerk-issuer-url>
bunx convex env set OR3_ADMIN_JWT_SECRET=<your-admin-jwt-secret>
```

### `storage`

#### `storage.enabled`

- Type: `boolean`
- Default: `false`
- Env: `OR3_STORAGE_ENABLED`
- Purpose: Enables cloud file uploads and download gateway.

#### `storage.provider`

- Type: `'fs' | 'convex' | 's3' | 'custom'`
- Default: `'convex'`
- Env: `NUXT_PUBLIC_STORAGE_PROVIDER`
- Purpose: Selects object storage backend.

#### `storage.allowedMimeTypes`

- Type: `string[]`
- Default: `['image/jpeg','image/png','image/gif','image/webp','application/pdf','text/plain','text/markdown','text/csv','application/vnd.openxmlformats-officedocument.wordprocessingml.document']`
- Env: `OR3_STORAGE_ALLOWED_MIME_TYPES` (comma-separated)
- Purpose: Upload MIME allowlist enforced by the storage presign endpoint when `storage.allowAnyFileType` is `false`.

#### `storage.allowAnyFileType`

- Type: `boolean`
- Default: `true`
- Env: `OR3_STORAGE_ALLOW_ANY_FILE_TYPE`
- Purpose: Allows authenticated workspace writers to upload MIME types outside the configured allowlist, so Cloud can store any file. Set `false` to restrict uploads to `storage.allowedMimeTypes`. Size, quota, hash, and safe download policy still apply. Updated gateway clients advertise the typed file-kind `v1` capability; older clients receive HTTP 426 with update guidance before a generic file is admitted or returned.

#### `storage.workspaceQuotaBytes`

- Type: `number | undefined`
- Default: `undefined`
- Env: `OR3_STORAGE_WORKSPACE_QUOTA_BYTES`
- Purpose: Optional per-workspace storage quota in bytes.

#### `storage.gcRetentionSeconds`

- Type: `number`
- Default: `2592000`
- Env: `OR3_STORAGE_GC_RETENTION_SECONDS`
- Purpose: Default retention used by `POST /api/storage/gc/run` when not provided in request.

#### `storage.gcCooldownMs`

- Type: `number`
- Default: `60000`
- Env: `OR3_STORAGE_GC_COOLDOWN_MS`
- Purpose: Cooldown between manual storage GC runs per workspace.

### `services.llm.openRouter`

#### `services.llm.openRouter.instanceApiKey`

- Type: `string | undefined`
- Default: `undefined`
- Env: `OPENROUTER_API_KEY`
- Purpose: Instance-provided OpenRouter key (host-managed).
- Notes: Used as fallback when users don’t supply a key.

#### `services.llm.openRouter.allowUserOverride`

- Type: `boolean`
- Default: `true`
- Env: `OR3_OPENROUTER_ALLOW_USER_OVERRIDE`
- Purpose: Allows user-provided keys.
- Strict mode rule: if `false`, `instanceApiKey` must be present.

#### `services.llm.openRouter.requireUserKey`

- Type: `boolean`
- Default: `false`
- Env: `OR3_OPENROUTER_REQUIRE_USER_KEY`
- Purpose: Forces users to supply their own keys.
- Strict mode rule: cannot be `true` while `allowUserOverride` is `false`.

#### `services.llm.openRouter.baseUrl`

- Type: `string`
- Default: `'https://openrouter.ai/api/v1'`
- Env: `OR3_OPENROUTER_BASE_URL`
- Purpose: OpenRouter-compatible base URL for proxy setups.

#### Direct OpenAI (environment only)

- Env: `OR3_OPENAI_API_KEY` (optional instance key, Cloud only) and `OR3_OPENAI_BASE_URL` (default `https://api.openai.com/v1`).
- Purpose: OpenAI models listed as `@openai/<model>` and billed to the OpenAI key. Users can save their own key under **AI Settings → OpenAI**; it is stored in the account secret vault (Cloud) or this device's local-only KV (local mode) and is preferred over the instance key. See [OpenAI keys](/documentation/auth/reference#direct-openai-keys).

### `limits`

These are instance-level usage limits (mostly for SSR / hosted deployments).

#### `limits.enabled`

- Type: `boolean`
- Default: `true`
- Env: `OR3_LIMITS_ENABLED`
- Purpose: Enables rate limiting / quotas.

#### `limits.requestsPerMinute`

- Type: `number`
- Default: `20`
- Env: `OR3_REQUESTS_PER_MINUTE`
- Purpose: Per-user request limit for LLM calls.
- Requests are counted by signed-in user or, without accounts, by IP. The model proxy refuses a caller who has used up the limit before reading their upload. A request rejected as invalid does not count towards the limit, but each caller may make at most three times this many upload attempts a minute.
- With accounts on, a signed-out caller gets HTTP 401 before the upload is read.

#### `limits.maxConversations`

- Type: `number`
- Default: `0`
- Env: `OR3_MAX_CONVERSATIONS`
- Purpose: Cap on conversations per user.
- Notes: `0` means unlimited.

#### `limits.maxMessagesPerDay`

- Type: `number`
- Default: `0`
- Env: `OR3_MAX_MESSAGES_PER_DAY`
- Purpose: Server request cap over a rolling 24 hours. Set `0` for unlimited requests.
- The server counts requests by authenticated user or, for anonymous traffic, by IP. It checks attachments and context before charging. Each foreground tool round makes a separate request. Background rounds run within one request. A dispatch that fails after charging, including a capacity rejection, can still count.
- A daily rejection returns HTTP 429 with `ERR_DAILY_LIMIT`, `Retry-After` and `X-DailyLimit-Remaining`. The browser uses the server response rather than counting local conversation rows.

#### `limits.storageProvider`

- Type: `'memory' | 'sqlite' | 'convex'` (custom registered providers are also supported)
- Default:
  - `'convex'` when Convex sync is enabled
  - otherwise `'memory'`
- Env: `OR3_LIMITS_STORAGE_PROVIDER`
- Purpose: Where rate limit counters are stored.
- Notes: Redis and Postgres are reserved for future providers and are rejected;
  use a registered provider or `memory`. Configured persistent stores must be
  registered and available; Convex does not fall back to process-local memory
  during startup or backend failures. Select `memory` explicitly for local
  counters. Limits can select their backend independently of workspace sync.

#### `limits.operationRateLimits`

- Type: `Record<string, { windowMs?: number; maxRequests?: number }>`
- Default: `{}`
- Env: `OR3_RATE_LIMIT_OVERRIDES_JSON`
- Purpose: Override per-operation thresholds for sync/storage/auth/workflow rate limits.
- The default `workspace:create` limit is 10 attempts per account per minute across direct creation, restores and template copies. The default `workspace:template:view` limit is 30 counter writes per client IP per minute across public templates. Both limits apply per server process.

- Example:

```json
{
  "storage:upload": { "maxRequests": 20, "windowMs": 60000 },
  "workflow:background": { "maxRequests": 10, "windowMs": 60000 }
}
```

### `security`

#### `security.allowedOrigins`

- Type: `string[]`
- Default: `[]`
- Env: `OR3_ALLOWED_ORIGINS` (comma-separated)
- Purpose: CORS allowlist.

#### `security.forceHttps`

- Type: `boolean`
- Default: `NODE_ENV === 'production'`
- Env: `OR3_FORCE_HTTPS`
- Purpose: Redirect HTTP to HTTPS.

#### `security.proxy.trustProxy`

- Type: `boolean`
- Default: `false`
- Env: `OR3_TRUST_PROXY`
- Purpose: Trust reverse-proxy headers (`X-Forwarded-*`) for client IP, host, and protocol.
- Notes:
  - Enable this only when the application is reachable exclusively through a proxy that overwrites forwarded headers.
  - Admin mutations fail closed when trusted `X-Forwarded-Host` or `X-Forwarded-Proto` values are missing or malformed.

#### `security.proxy.forwardedForHeader`

- Type: `'x-forwarded-for' | 'x-real-ip'`
- Default: `'x-forwarded-for'`
- Env: `OR3_FORWARDED_FOR_HEADER`
- Purpose: Which header to treat as the client IP.

### `backgroundStreaming`

SSR-only background processing for AI streams.

#### `backgroundStreaming.enabled`

- Type: `boolean`
- Default: `false`
- Env: `OR3_BACKGROUND_STREAMING_ENABLED`
- Purpose: Enables server-side background streaming.

#### `backgroundStreaming.storageProvider`

- Type: `'memory' | 'sqlite' | 'convex' | 'redis'`
- Default: `'memory'` in the typed builder. Environment-derived configuration inherits `sync.provider` when sync is enabled, otherwise `'memory'`.
- First-party registered implementations: memory, SQLite, and Convex. A selectable ID such as Redis requires an implementation; the ID alone does not supply one.
- Env: `OR3_BACKGROUND_STREAMING_PROVIDER`
- Purpose: Where background job state is stored.

#### `backgroundStreaming.maxConcurrentJobs`

- Type: `number`
- Default: `20`
- Env: `OR3_BACKGROUND_MAX_JOBS`
- Purpose: Global concurrency limit.

#### `backgroundStreaming.maxConcurrentJobsPerUser`

- Type: `number`
- Default: `5`
- Env: `OR3_BACKGROUND_MAX_JOBS_PER_USER`
- Purpose: Per-user concurrency cap for background jobs.

#### `backgroundStreaming.jobTimeoutSeconds`

- Type: `number`
- Default: `300`
- Env: `OR3_BACKGROUND_JOB_TIMEOUT`
- Purpose: Job timeout.

#### `backgroundStreaming.encryptionKey`

- Type: `string` (at least 32 characters)
- Default: none
- Env: `OR3_BACKGROUND_ENCRYPTION_KEY`
- Purpose: Runtime-only encryption key for resumable job credentials; required
  when background streaming is enabled.

### `admin`

SSR-only admin controls.

#### `admin.basePath`

- Type: `string`
- Default: `"/admin"`
- Env: `OR3_ADMIN_BASE_PATH`
- Purpose: Admin route base path.

#### `admin.allowedHosts`

- Type: `string[]`
- Default: `[]`
- Env: `OR3_ADMIN_ALLOWED_HOSTS` (comma-separated)
- Purpose: Host allowlist for admin routes.

#### `admin.allowRestart`

- Type: `boolean`
- Default: `false`
- Env: `OR3_ADMIN_ALLOW_RESTART`
- Purpose: Enables restart button in admin.

#### `admin.allowRebuild`

- Type: `boolean`
- Default: `false`
- Env: `OR3_ADMIN_ALLOW_REBUILD`
- Purpose: Enables rebuild + restart in admin.

#### `admin.rebuildCommand`

- Type: `string`
- Default: `"bun run build"`
- Env: `OR3_ADMIN_REBUILD_COMMAND`
- Purpose: Command executed for rebuilds.

#### `admin.extensionMaxZipBytes`

- Type: `number`
- Default: `25 * 1024 * 1024` (25MB)
- Env: `OR3_ADMIN_EXTENSION_MAX_ZIP_BYTES`
- Purpose: Max uploaded extension zip size.

#### `admin.extensionMaxFiles`

- Type: `number`
- Default: `2000`
- Env: `OR3_ADMIN_EXTENSION_MAX_FILES`
- Purpose: Max number of files in an extension.

#### `admin.extensionMaxTotalBytes`

- Type: `number`
- Default: `200 * 1024 * 1024` (200MB)
- Env: `OR3_ADMIN_EXTENSION_MAX_TOTAL_BYTES`
- Purpose: Max unpacked extension size.

#### `admin.extensionAllowedExtensions`

- Type: `string[]`
- Default: a conservative allowlist (see `DEFAULT_OR3_CLOUD_CONFIG`)
- Env: `OR3_ADMIN_EXTENSION_ALLOWED_EXTENSIONS` (comma-separated)
- Purpose: Allowed file extensions inside extension installs.

---

## Strict Mode and Validation

`defineOr3CloudConfig()` runs in strict mode by default in production:

- strict is enabled when `NODE_ENV === 'production'` or `OR3_STRICT_CONFIG === 'true'`.
- strict mode enforces required secrets (Clerk keys, Convex URL, OpenRouter constraints).

---

## Common Config Examples

### Local-Only (Static)

Static builds do not support SSR auth/sync/storage.

```bash
SSR_AUTH_ENABLED=false

OR3_SITE_NAME="OR3"
OR3_DEFAULT_THEME="retro"
OR3_DISABLED_THEMES=
OR3_DOCUMENTS_ENABLED=true
OR3_WORKFLOWS_ENABLED=false
```

### Minimal Cloud (SSR + Auth + Sync)

```bash
SSR_AUTH_ENABLED=true
AUTH_PROVIDER=clerk
NUXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_...
NUXT_CLERK_SECRET_KEY=sk_...

OR3_SYNC_ENABLED=true
OR3_SYNC_PROVIDER=convex
VITE_CONVEX_URL=https://your-deployment.convex.cloud
```

### Hosted / Locked-Down (No User Keys)

```bash
SSR_AUTH_ENABLED=true
AUTH_PROVIDER=clerk
NUXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_...
NUXT_CLERK_SECRET_KEY=sk_...

OR3_SYNC_ENABLED=true
VITE_CONVEX_URL=https://your-deployment.convex.cloud

# Host-provided OpenRouter key, users cannot override
OPENROUTER_API_KEY=or_...
OR3_OPENROUTER_ALLOW_USER_OVERRIDE=false

# Rate limiting enabled and persisted
OR3_LIMITS_ENABLED=true
OR3_REQUESTS_PER_MINUTE=10
OR3_LIMITS_STORAGE_PROVIDER=convex

# Security hardening
OR3_ALLOWED_ORIGINS=https://chat.example.com
OR3_FORCE_HTTPS=true

# Optional strict mode even outside production
OR3_STRICT_CONFIG=true
```

---

## Related

- [Base Config](/documentation/cloud/configure)
- [Cloud Config](/documentation/cloud/configure)
- [Cloud Source Wizard](/documentation/cloud/or3-cloud-wizard)
- [Environment and Provider Settings Reference](/documentation/cloud/environment-reference)
- [Auth System](/documentation/cloud/auth-system)
- [Sync Layer](/documentation/cloud/sync-layer)
- [Storage Layer](/documentation/cloud/storage-layer)
- [Troubleshooting](/documentation/cloud/troubleshooting)

## Shop storefront

`OR3_SHOP_ENABLED` defaults to `false`. On supported signed-in server sites, **Admin → Features → Shop** persists the storefront setting and applies it on subsequent requests. See [OR3 Shop](/documentation/plugins/shop).
