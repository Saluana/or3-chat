/**
 * @module server/admin/config/config-metadata.ts
 *
 * Purpose:
 * Defines the schema and human-readable metadata for all system configuration options.
 * Serves as the source of truth for UI labels, descriptions, and logical grouping
 * in the admin dashboard.
 *
 * Responsibilities:
 * - Maintenance of the global CONFIG_METADATA registry.
 * - Definition of the EnrichedConfigEntry type for UI consumption.
 * - Providing lookup utilities for configuration groups and individual keys.
 *
 * Non-goals:
 * - Does not handle environment variable resolution (see resolve-config.ts).
 * - Does not handle persistence to disk (see env-file.ts).
 */

/**
 * Metadata for a single configuration entry.
 *
 * Purpose:
 * Provides the necessary context to render a configuration field in the UI
 * and validate its value type.
 */
export type ConfigMetadata = {
    /** Human-readable label for the configuration setting */
    label: string;
    /** Detailed description of what the setting does and its impact */
    description: string;
    /** Group category for UI organization and navigation */
    group: ConfigGroup;
    /** Relative display order within the assigned group */
    order?: number;
    /** Expected data type of the value for UI input selection */
    valueType?: 'string' | 'boolean' | 'number';
};

/**
 * Human-readable categories for grouping configuration settings in the UI.
 *
 * Architecture:
 * These groups are used to generate the navigation tabs or sections in the
 * Admin Dashboard > Settings interface.
 */
export const CONFIG_GROUPS = [
    'Auth',
    'Sync',
    'Storage',
    'UI & Branding',
    'Features',
    'Limits & Security',
    'Background Processing',
    'Admin',
    'External Services',
] as const;

export type ConfigGroup = (typeof CONFIG_GROUPS)[number];

type SettingDefinition = [
    key: string, order: number, label: string, description: string, valueType?: ConfigMetadata['valueType'],
];

function settings(group: ConfigGroup, definitions: SettingDefinition[]): Record<string, ConfigMetadata> {
    return Object.fromEntries(definitions.map(([key, order, label, description, valueType]) => [
        key, { label, description, group, order, ...(valueType && { valueType }) },
    ]));
}

/**
 * Central registry of configuration metadata.
 *
 * Maps environment variable names to their descriptive metadata. Every key
 * intended for editing via the admin dashboard should be registered here.
 */
export const CONFIG_METADATA: Record<string, ConfigMetadata> = {
    OR3_STORAGE_CAPACITY_WARNING_PERCENT: { label: 'Capacity warning (%)', description: 'Warn when measured host volume usage reaches this percentage. Advisory only; does not change upload quotas. Applies after page refresh.', group: 'Storage', valueType: 'number' },
    OR3_STORAGE_CAPACITY_CRITICAL_PERCENT: { label: 'Capacity critical (%)', description: 'Critical warning for measured host volume capacity. Must be greater than the warning percentage. S3 capacity remains unknown.', group: 'Storage', valueType: 'number' },

    OR3_CHAT_TOOL_ITERATIONS: { label: 'Instance tool iterations', description: 'Maximum model tool rounds per response. Set to 0 for unlimited rounds.', group: 'Limits & Security', valueType: 'number' },
    OR3_CHAT_GENERATED_IMAGES: { label: 'Instance generated images', description: 'Maximum generated images saved per response.', group: 'Limits & Security', valueType: 'number' },
    ...settings('Auth', [
        ['SSR_AUTH_ENABLED', 1, 'Enable Server-Side Auth',
            'Enable server-side rendering with authentication (required for cloud deployments)', 'boolean'],
        ['AUTH_PROVIDER', 2, 'Auth Provider',
            'Authentication provider to use (e.g., clerk, local)'],
        ['OR3_AUTH_PROVIDER', 2, 'Auth Provider (Alias)',
            'Alias for AUTH_PROVIDER used by the cloud install wizard.'],
        ['NUXT_PUBLIC_CLERK_PUBLISHABLE_KEY', 3, 'Clerk Publishable Key',
            'Clerk publishable API key for client-side authentication'],
        ['NUXT_CLERK_SECRET_KEY', 4, 'Clerk Secret Key',
            'Clerk secret API key for server-side authentication'],
        ['OR3_GUEST_ACCESS_ENABLED', 5, 'Allow Guest Access',
            'Allow unauthenticated users to chat using their own OpenRouter key', 'boolean'],
        ['OR3_BASIC_AUTH_JWT_SECRET', 6, 'Basic Auth JWT Secret',
            'Signing secret for the basic-auth access token JWT'],
        ['OR3_BASIC_AUTH_REFRESH_SECRET', 7, 'Basic Auth Refresh Secret',
            'Optional separate signing secret for basic-auth refresh tokens'],
        ['OR3_BASIC_AUTH_ACCESS_TTL_SECONDS', 8, 'Basic Auth Access TTL',
            'Access token TTL in seconds for basic-auth sessions', 'number'],
        ['OR3_BASIC_AUTH_REFRESH_TTL_SECONDS', 9, 'Basic Auth Refresh TTL',
            'Refresh token TTL in seconds for basic-auth sessions', 'number'],
        ['OR3_BASIC_AUTH_DB_PATH', 10, 'Basic Auth DB Path',
            'Filesystem path for the basic-auth provider SQLite database'],
        ['OR3_BASIC_AUTH_BOOTSTRAP_EMAIL', 11, 'Basic Auth Bootstrap Email',
            'Initial admin account email used on first boot of basic-auth'],
        ['OR3_BASIC_AUTH_BOOTSTRAP_PASSWORD', 12, 'Basic Auth Bootstrap Password',
            'Initial admin account password used on first boot of basic-auth'],
    ]),

    ...settings('Sync', [
        ['OR3_SYNC_ENABLED', 1, 'Enable Sync',
            'Enable real-time data synchronization across devices', 'boolean'],
        ['OR3_CLOUD_SYNC_ENABLED', 1, 'Enable Sync (Alias)',
            'Alias for OR3_SYNC_ENABLED used by the cloud install wizard', 'boolean'],
        ['OR3_SYNC_PROVIDER', 2, 'Sync Provider',
            'Backend provider for data synchronization (e.g., convex, local)'],
        ['VITE_CONVEX_URL', 3, 'Convex URL',
            'Convex backend URL for sync and storage services'],
        ['CONVEX_SELF_HOSTED_ADMIN_KEY', 4, 'Convex Admin Key',
            'Server-side Convex admin key for super admin dashboard access'],
        ['OR3_SQLITE_DB_PATH', 5, 'SQLite DB Path',
            'Path to the SQLite database file used by the sqlite sync provider'],
        ['OR3_SQLITE_DRIVER', 5, 'SQLite Runtime',
            'Native SQLite runtime: better-sqlite3, Bun, Turso/libSQL, or Cloudflare D1'],
        ['OR3_SQLITE_TURSO_URL', 5, 'Turso Database URL',
            'Remote libSQL/Turso database URL used by the Turso runtime'],
        ['OR3_SQLITE_TURSO_AUTH_TOKEN', 5, 'Turso Auth Token',
            'Server-side authentication token for the Turso database'],
        ['OR3_SQLITE_D1_BINDING', 5, 'Cloudflare D1 Binding',
            'D1 binding name from the Cloudflare Worker configuration'],
        ['OR3_SQLITE_PRAGMA_JOURNAL_MODE', 6, 'SQLite Journal Mode',
            'PRAGMA journal_mode value for sqlite sync provider (recommended: WAL)'],
        ['OR3_SQLITE_PRAGMA_SYNCHRONOUS', 7, 'SQLite Synchronous',
            'PRAGMA synchronous value for sqlite sync provider (recommended: NORMAL)'],
        ['OR3_SQLITE_ALLOW_IN_MEMORY', 8, 'SQLite Allow In Memory',
            'Allow sqlite sync provider to use an in-memory DB in non-test environments', 'boolean'],
        ['OR3_SQLITE_STRICT', 9, 'SQLite Strict Mode',
            'Reject in-memory sqlite DB configuration when true', 'boolean'],
    ]),

    ...settings('Storage', [
        ['OR3_STORAGE_ENABLED', 1, 'Enable Cloud Storage',
            'Enable cloud storage for file uploads and attachments', 'boolean'],
        ['OR3_CLOUD_STORAGE_ENABLED', 1, 'Enable Cloud Storage (Alias)',
            'Alias for OR3_STORAGE_ENABLED used by the cloud install wizard', 'boolean'],
        ['NUXT_PUBLIC_STORAGE_PROVIDER', 2, 'Storage Provider',
            'Backend provider for cloud file storage (e.g., convex, local)'],
        ['OR3_STORAGE_ALLOWED_MIME_TYPES', 3, 'Allowed MIME Types',
            'Comma-separated allowlist for upload MIME types'],
        ['OR3_STORAGE_ALLOW_ANY_FILE_TYPE', 4, 'Allow Any File Type',
            'Permit authenticated workspace writers to upload MIME types outside the allowlist', 'boolean'],
        ['OR3_STORAGE_WORKSPACE_QUOTA_BYTES', 5, 'Workspace Storage Quota (Bytes)',
            'Optional per-workspace storage quota in bytes', 'number'],
        ['OR3_STORAGE_GC_RETENTION_SECONDS', 6, 'Storage GC Retention (Seconds)',
            'Default retention window used by storage GC', 'number'],
        ['OR3_STORAGE_GC_COOLDOWN_MS', 7, 'Storage GC Cooldown (ms)',
            'Cooldown period between manual storage GC runs', 'number'],
        ['OR3_MAX_FILE_SIZE_BYTES', 8, 'Max Local File Size',
            'Maximum file size for local uploads in bytes (e.g., 10485760 for 10MB)', 'number'],
        ['OR3_MAX_CLOUD_FILE_SIZE_BYTES', 9, 'Max Cloud File Size',
            'Maximum file size for cloud uploads in bytes', 'number'],
        ['OR3_MAX_FILES_PER_MESSAGE', 10, 'Max Files Per Message',
            'Maximum number of files that can be attached to a single message', 'number'],
        ['OR3_LOCAL_STORAGE_QUOTA_MB', 11, 'Local Storage Quota (MB)',
            'Maximum local storage quota in megabytes for browser storage', 'number'],
        ['OR3_STORAGE_FS_ROOT', 12, 'FS Storage Root',
            'Absolute path used by the filesystem storage provider for blob data'],
        ['OR3_STORAGE_FS_TOKEN_SECRET', 13, 'FS Storage Token Secret',
            'Signing secret used by filesystem storage presigned URL tokens'],
        ['OR3_STORAGE_FS_URL_TTL_SECONDS', 14, 'FS Storage URL TTL',
            'Presigned URL lifetime in seconds for filesystem storage', 'number'],
    ]),

    ...settings('UI & Branding', [
        ['OR3_SITE_NAME', 1, 'Site Name',
            'The name people see when they use your site.'],
        ['OR3_SITE_DESCRIPTION', 2, 'Site Description',
            'A short introduction to your site.'],
        ['OR3_LOGO_URL', 3, 'Logo image link',
            'A link to the image used as your site logo.'],
        ['OR3_FAVICON_URL', 4, 'Browser tab icon link',
            'A link to the small icon shown on browser tabs.'],
        ['OR3_DEFAULT_THEME', 5, 'Site default theme',
            'The starting theme for users who have not chosen one. Choose one of the themes included in your installation.'],
        ['OR3_DISABLED_THEMES', 6, 'Hidden themes',
            'Choose themes to hide from the theme picker. Keep the site default available.'],
        ['OR3_DEFAULT_PANE_COUNT', 6, 'Starting chat panels',
            'How many chat panels open side by side for a new workspace. Choose 1 to 4. Custom workspace layouts and small screens may show fewer.', 'number'],
        ['OR3_MAX_PANES', 7, 'Maximum chat panels',
            'The most chat panels someone can open side by side. Choose 1 to 8. Custom workspace layouts may allow fewer.', 'number'],
        ['OR3_SIDEBAR_COLLAPSED', 8, 'Start with the sidebar closed',
            'Start with the navigation sidebar closed for people who have not chosen their own preference.', 'boolean'],
        ['OR3_TERMS_URL', 9, 'Terms of service link',
            'A link to the page that explains your terms of service.'],
        ['OR3_PRIVACY_URL', 10, 'Privacy policy link',
            'A link to the page that explains how you handle personal data.'],
    ]),

    ...settings('Features', [
        ['OR3_WORKFLOWS_ENABLED', 1, 'Workflows',
            'Automate tasks with the Workflows plugin. The plugin must also be installed and enabled for the workspace.', 'boolean'],
        ['OR3_WORKFLOWS_EDITOR', 2, 'Workflow editor',
            'Build workflows by connecting steps visually. Requires the Workflows plugin.', 'boolean'],
        ['OR3_WORKFLOWS_SLASH_COMMANDS', 3, 'Workflow shortcuts',
            'Start a workflow by typing / in a chat. Requires the Workflows plugin.', 'boolean'],
        ['OR3_WORKFLOWS_EXECUTION', 4, 'Run workflows',
            'Let people run the workflows they create. Requires the Workflows plugin.', 'boolean'],
        ['OR3_DOCUMENTS_ENABLED', 5, 'Documents',
            'Create and edit documents alongside chats.', 'boolean'],
        ['OR3_BACKUP_ENABLED', 6, 'Backups',
            'Save a copy of a workspace and restore it later.', 'boolean'],
        ['OR3_MENTIONS_ENABLED', 7, 'Chat references',
            'Type @ in a chat to reference documents or other conversations.', 'boolean'],
        ['OR3_MENTIONS_DOCUMENTS', 8, 'Document references',
            'Reference a document in a chat. Requires Chat references and Documents.', 'boolean'],
        ['OR3_MENTIONS_CONVERSATIONS', 9, 'Conversation references',
            'Reference another conversation in a chat. Requires Chat references.', 'boolean'],
        ['OR3_DASHBOARD_ENABLED', 10, 'Dashboard',
            'Make the dashboard available in the app.', 'boolean'],
        ['OR3_SHOP_ENABLED', 11, 'Shop',
            'Let people browse and add the plugins you list. Turning this off never removes plugins people already have.', 'boolean'],
    ]),

    ...settings('Limits & Security', [
        ['OR3_ALLOWED_ORIGINS', 1, 'Allowed Origins',
            'Comma-separated list of allowed CORS origins'],
        ['OR3_FORCE_HTTPS', 2, 'Force HTTPS',
            'Redirect all HTTP requests to HTTPS', 'boolean'],
        ['OR3_TRUST_PROXY', 2, 'Trust Proxy',
            'Trust proxy forwarded headers for client IP and host resolution', 'boolean'],
        ['OR3_FORWARDED_FOR_HEADER', 2, 'Forwarded For Header',
            'Header to treat as the canonical client IP'],
        ['OR3_STRICT_CONFIG', 2, 'Strict Config Validation',
            'Enable strict cloud config validation in non-production environments', 'boolean'],
        ['OR3_LIMITS_ENABLED', 3, 'Enable Rate Limiting',
            'Enable rate limiting for API requests', 'boolean'],
        ['OR3_REQUESTS_PER_MINUTE', 4, 'Requests Per Minute',
            'Maximum API requests allowed per minute per user', 'number'],
        ['OR3_MAX_MESSAGES_PER_DAY', 5, 'Max Messages Per Day',
            'Maximum messages a user can send per day', 'number'],
        ['OR3_MAX_CONVERSATIONS', 6, 'Max Conversations',
            'Maximum number of conversations per user', 'number'],
        ['OR3_LIMITS_STORAGE_PROVIDER', 7, 'Rate Limit Storage Provider',
            'Backend for rate-limit data: memory or Convex.'],
        ['OR3_RATE_LIMIT_OVERRIDES_JSON', 8, 'Rate Limit Overrides (JSON)',
            'JSON map of per-operation rate limit overrides'],
    ]),

    ...settings('Background Processing', [
        ['OR3_BACKGROUND_STREAMING_ENABLED', 1, 'Enable Background Streaming',
            'Enable background job processing for AI streaming', 'boolean'],
        ['OR3_BACKGROUND_STREAMING_PROVIDER', 2, 'Background Job Provider',
            'Backend provider for background job processing'],
        ['OR3_BACKGROUND_MAX_JOBS', 3, 'Max Concurrent Jobs',
            'Maximum number of background jobs running concurrently', 'number'],
        ['OR3_BACKGROUND_MAX_JOBS_PER_USER', 4, 'Max Concurrent Jobs Per User',
            'Maximum concurrent background jobs allowed per user', 'number'],
        ['OR3_BACKGROUND_JOB_TIMEOUT', 5, 'Job Timeout (seconds)',
            'Timeout for background jobs in seconds', 'number'],
        ['OR3_BACKGROUND_ENCRYPTION_KEY', 6, 'Background Encryption Key',
            'Runtime-only secret (at least 32 characters) used to encrypt resumable job credentials'],
    ]),

    ...settings('Admin', [
        ['OR3_ADMIN_BASE_PATH', 1, 'Admin Base Path',
            'Alias URL path for admin panel (redirects to /admin)'],
        ['OR3_ADMIN_ALLOWED_HOSTS', 2, 'Admin Allowed Hosts',
            'Comma-separated list of hosts allowed to access admin panel'],
        ['OR3_ADMIN_ALLOW_RESTART', 3, 'Allow Server Restart',
            'Enable the server restart button in admin panel (use with caution)', 'boolean'],
        ['OR3_ADMIN_ALLOW_REBUILD', 4, 'Allow Rebuild & Restart',
            'Enable the rebuild & restart button in admin panel (use with caution)', 'boolean'],
        ['OR3_ADMIN_REBUILD_COMMAND', 5, 'Rebuild Command',
            'Command to execute when rebuilding (e.g., "bun run build")'],
        ['OR3_DISABLE_NON_CORE_PLUGINS', 6, 'Disable Non-Core Plugins (Safe Mode)',
            'Boot-time recovery switch that prevents non-core plugin discovery and execution', 'boolean'],
        ['OR3_PLUGIN_RUNTIME_SHADOW_ENABLED', 7, 'Plugin Runtime Shadow Observer',
            'Observe V1 plugin outcomes without controlling imports, registration, or cleanup', 'boolean'],
        ['OR3_ADMIN_EXTENSION_MAX_ZIP_BYTES', 8, 'Max Extension Zip Size',
            'Maximum size for uploaded extension ZIP files in bytes', 'number'],
        ['OR3_ADMIN_EXTENSION_MAX_FILES', 9, 'Max Files Per Extension',
            'Maximum number of files allowed in an extension package', 'number'],
        ['OR3_ADMIN_EXTENSION_MAX_TOTAL_BYTES', 10, 'Max Total Extension Size',
            'Maximum total size of all files in an extension package', 'number'],
        ['OR3_ADMIN_EXTENSION_ALLOWED_EXTENSIONS', 11, 'Allowed File Extensions',
            'Comma-separated list of allowed file extensions in plugins (e.g., .js,.ts,.vue)'],
    ]),

    ...settings('External Services', [
        ['OPENROUTER_API_KEY', 1, 'OpenRouter API Key',
            'API key for OpenRouter AI model access'],
        ['OR3_OPENROUTER_BASE_URL', 2, 'OpenRouter Base URL',
            'Base URL for OpenRouter-compatible API requests'],
        ['OR3_OPENROUTER_ALLOW_USER_OVERRIDE', 3, 'Allow User API Key Override',
            'Allow users to provide their own OpenRouter API keys', 'boolean'],
        ['OR3_OPENROUTER_REQUIRE_USER_KEY', 4, 'Require User API Key',
            'Require users to provide their own OpenRouter API keys (ignore instance key)', 'boolean'],
    ]),
};

/**
 * Retrieves metadata for a specific configuration key.
 *
 * Purpose:
 * Allows the configuration manager to pull schema information during enrichment.
 *
 * @param key - The environment variable key (e.g., 'SSR_AUTH_ENABLED')
 */
export function getConfigMetadata(key: string): ConfigMetadata | undefined {
    return CONFIG_METADATA[key];
}

/**
 * A configuration entry augmented with its schema metadata.
 *
 * Purpose:
 * This is the primary data structure sent to the Admin Dashboard. It combines
 * raw environment values with human-friendly display information.
 *
 * Constraints:
 * - Key names must match the whitelist in config-manager.ts.
 * - Value may be masked (e.g., '******') before reaching this structure.
 */
export type EnrichedConfigEntry = {
    application: import('../../../shared/admin/configuration').ConfigurationApplication;
    editable: boolean;
    /** The environment variable key name */
    key: string;
    /** The current value (masked if it's a secret) */
    value: string | null;
    /** Whether the value is currently masked (e.g., '******') */
    masked: boolean;
    /** Human-readable label from CONFIG_METADATA */
    label: string;
    /** Detailed description from CONFIG_METADATA */
    description: string;
    /** UI group category for navigation */
    group: ConfigGroup;
    /** Display order within the group */
    order: number;
    /** Value type for UI input rendering (e.g., checkboxes for booleans) */
    valueType: 'string' | 'boolean' | 'number';
};
