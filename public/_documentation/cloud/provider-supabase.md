# PostgreSQL and Supabase

This experimental package for **source installations** lets you select PostgreSQL, Supabase Auth and Supabase Storage independently. Use synthetic data and a disposable, unlinked local Supabase CLI project. Keep the managed installer, images and existing databases unchanged.

## Install

Use Node 24 and Bun. Run `bun run setup` with a custom source configuration. The wizard requests `or3-provider-supabase@0.1.0` once for all selected roles. For manual installation run `bun add --exact or3-provider-supabase@0.1.0` from Chat. Managed Docker profiles do not include this module.

For development, the wizard prefers an immediate sibling named `or3-provider-supabase`. Run `bun install --frozen-lockfile --omit peer --ignore-scripts` and `bun run build` in that sibling first. An incomplete checkout stops setup so it cannot silently switch to the registry.

Choose the roles **before building**. The host resolves both identifiers to one `or3-provider-supabase/nuxt` entry. Build again when changing roles. Standard deployments and static builds need no new package.

| Setting | Full local example | Alternatives exercised locally |
| --- | --- | --- |
| `SSR_AUTH_ENABLED` | `true` | Required for these server roles |
| `OR3_AUTH_PROVIDER` | `supabase` | `basic-auth` with PostgreSQL and filesystem |
| `OR3_SYNC_PROVIDER` | `postgresql` | `sqlite` with Supabase Auth and Storage |
| `NUXT_PUBLIC_STORAGE_PROVIDER` | `supabase` | `fs` with Basic Auth and PostgreSQL |
| `OR3_CLOUD_SYNC_ENABLED` | `true` | `false` keeps the workspace store for authentication |
| `OR3_CLOUD_STORAGE_ENABLED` | `true` | `false` omits the object adapter |
| `OR3_AUTH_LOCK_PAGE_ENABLED` | `true` | Optional sign-in screen |

Keep the other providers' own settings for mixed setups. The database selector is `postgresql`. The existing limits identifier `postgres` has a separate meaning.

## Local credentials

The provider README includes a self-cleaning `bun run test:local` journey for the built server. It uses the CLI's JSON status internally. For a separate manual fixture, use only the local project's values below. Keep database credentials and keys in the server process or a protected, ignored environment file. Never put them in a public variable, paste them in a log or commit them.

| Role | Server variable | Local source |
| --- | --- | --- |
| PostgreSQL | `OR3_POSTGRES_DATABASE_URL` | Direct `DB_URL` with schema creation rights |
| Auth or Storage | `OR3_SUPABASE_URL` | Loopback `API_URL` without a path |
| Auth | `OR3_SUPABASE_ANON_KEY` | `ANON_KEY` |
| Storage | `OR3_SUPABASE_SERVICE_ROLE_KEY` | `SERVICE_ROLE_KEY` |
| Storage | `OR3_SUPABASE_BUCKET` | Existing private bucket with no client access policies |

The default `local` mode accepts only loopback endpoints. The API and database have separate TLS options. Select `OR3_SUPABASE_CONNECTION=tls` for an HTTPS origin with a DNS name and no path or credentials. Select `OR3_POSTGRES_CONNECTION=tls` for a PostgreSQL URL with a DNS name, database, username and password. URL-encode credentials. Omit fragments and query options. Node must trust the certificate chain and the name must match. A hosted project has not been tested. Keep test and recovery commands pointed exclusively at disposable local services.

## Sign-in and account management

The lock page supports email and password, signup, invitation codes, email confirmation, and password recovery. Include `{{ .Token }}` in the Supabase confirmation and recovery email templates. Use the Account menu to change a password or sign out. OR3 checks registration mode, invites and membership separately from the identity provider. Use HTTPS for production-mode cookies.

To show Google and GitHub, enable the desired providers in Supabase Auth. Keep their app secrets there. Register Supabase's callback with the OAuth apps and allow only the corresponding Chat callback in Supabase, for example `https://chat.example.org/api/supabase/callback?state=*`. Set the Chat server's `OR3_SUPABASE_OAUTH_PROVIDERS=google,github`. Omit either provider to hide it. Leave the setting empty to hide both. The browser starts a PKCE flow and the server verifies the callback state before establishing the session.

Self-service erasure requires a dedicated Supabase identity project, fresh password proof and the existing versioned SQLite and S3 deletion service. When `OR3_ACCOUNT_DELETION_DEDICATED_SUPABASE=true`, setup keeps the existing service role key for the same Auth project even with S3. Keep this key until pending deletions finish, including after closing intake. Before switching projects or removing Supabase Auth, finish those deletions and disable the dedicated setting. Enter the new project’s service role key when changing Storage origins. See the provider's `AUTH.md` before enabling it. The all-Supabase stack has no erasure worker.

## PostgreSQL services and upgrades

The PostgreSQL role owns a private `or3` schema. Keep it outside the Data API. On first use a transaction lock protects migration and receipt verification. Preserve an independent backup before upgrading. If a checksum, role or ownership check fails, keep the original database intact and investigate. Never reset migration receipts.

- Set `OR3_LIMITS_STORAGE_PROVIDER=postgresql` to share provider-backed counters. Configured plugin connections and the MCP inbox use the workspace database. Their host permission and secret requirements still apply.
- Sync runs over the SSR gateway. PostgreSQL notifications wake authorized subscribers. Polling remains available. Set `OR3_POSTGRESQL_LISTEN=false` with transaction poolers. Port 6543 uses polling automatically.
- Document previews honor workspace access. Explicit history maintenance retains receipts, active snapshot versions and tombstones. A stale client may need to bootstrap from a fresh snapshot. The provider retains damaged records for review and can hold writes against a damaged winner. See `POSTGRESQL.md` for owner-authorized repair.
- For background jobs enable `OR3_BACKGROUND_STREAMING_ENABLED=true`, select `OR3_BACKGROUND_STREAMING_PROVIDER=postgresql` and supply a stable server-only `OR3_BACKGROUND_ENCRYPTION_KEY` of at least 32 characters. PostgreSQL sync must be enabled. Browser tools and media have persistent checkpoints. Durable server delegation, project-bound execution and restarting an interrupted workflow are unavailable.
- Connect can use `OR3_CONNECT_PROVIDER=postgresql` with PostgreSQL workspaces. Configure a separate relay before enabling Connect. Webhooks share the workspace database and need their own encryption key. A crash between sync commit and enqueue can lose a notification. Deduplicate deliveries by event ID.

## Files and recovery

Enable data sync for Supabase Storage so the gateway can verify attachment metadata. For an accounts-only setup you can turn off both file storage and sync. Use a dedicated private bucket without client access policies. The default gateway verifies SHA-256 originals up to 50 MiB, subject to lower configured limits. Files over 1 MiB use temporary disk space. Set `OR3_SUPABASE_STORAGE_TRANSFERS=direct` only after reviewing the provider's `STORAGE.md`. Eligible uploads go to a temporary signed path and must pass verification before publication. Hard quotas use gateway uploads. Signed attachment links remain usable until expiry. Use the standard mode when immediate revocation matters. Admin status checks and storage usage reporting are available.

Workspace exports include verified originals. Offline recovery is a separate, local-only operator procedure in `RECOVERY.md`. Stop writers, preserve Auth subjects separately, and restore into a fresh migrated database and unused private bucket. Settled jobs, disabled webhook registrations, private templates, held writes and retained originals can transfer. Active work and mixed consumed file backends block the archive. Reauthorize external integrations and check permissions before reconnecting clients. History IDs rotate on restore.

The optional source container recipe in `deploy/README.md` operates independently of [managed Cloud updates and recovery](/documentation/cloud/deployment-operations). Immutable generations and destructive cleanup of canonical originals remain disabled. To roll back, stop candidate workers, restore the previous build, role settings and matching pre-upgrade stores, and verify sign-in, workspace access and file reads. Changing provider IDs does not migrate data.
