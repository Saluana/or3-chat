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
    // Auth
    'SSR_AUTH_ENABLED': {
        label: 'Enable Server-Side Auth',
        description: 'Enable server-side rendering with authentication (required for cloud deployments)',
        group: 'Auth',
        order: 1,
        valueType: 'boolean',
    },
    'AUTH_PROVIDER': {
        label: 'Auth Provider',
        description: 'Authentication provider to use (e.g., clerk, local)',
        group: 'Auth',
        order: 2,
    },
    'OR3_AUTH_PROVIDER': {
        label: 'Auth Provider (Alias)',
        description: 'Alias for AUTH_PROVIDER used by the cloud install wizard.',
        group: 'Auth',
        order: 2,
    },
    'NUXT_PUBLIC_CLERK_PUBLISHABLE_KEY': {
        label: 'Clerk Publishable Key',
        description: 'Clerk publishable API key for client-side authentication',
        group: 'Auth',
        order: 3,
    },
    'NUXT_CLERK_SECRET_KEY': {
        label: 'Clerk Secret Key',
        description: 'Clerk secret API key for server-side authentication',
        group: 'Auth',
        order: 4,
    },
    'OR3_GUEST_ACCESS_ENABLED': {
        label: 'Allow Guest Access',
        description: 'Allow unauthenticated users to chat using their own OpenRouter key',
        group: 'Auth',
        order: 5,
        valueType: 'boolean',
    },
    'OR3_BASIC_AUTH_JWT_SECRET': {
        label: 'Basic Auth JWT Secret',
        description: 'Signing secret for the basic-auth access token JWT',
        group: 'Auth',
        order: 6,
    },
    'OR3_BASIC_AUTH_REFRESH_SECRET': {
        label: 'Basic Auth Refresh Secret',
        description: 'Optional separate signing secret for basic-auth refresh tokens',
        group: 'Auth',
        order: 7,
    },
    'OR3_BASIC_AUTH_ACCESS_TTL_SECONDS': {
        label: 'Basic Auth Access TTL',
        description: 'Access token TTL in seconds for basic-auth sessions',
        group: 'Auth',
        order: 8,
        valueType: 'number',
    },
    'OR3_BASIC_AUTH_REFRESH_TTL_SECONDS': {
        label: 'Basic Auth Refresh TTL',
        description: 'Refresh token TTL in seconds for basic-auth sessions',
        group: 'Auth',
        order: 9,
        valueType: 'number',
    },
    'OR3_BASIC_AUTH_DB_PATH': {
        label: 'Basic Auth DB Path',
        description: 'Filesystem path for the basic-auth provider SQLite database',
        group: 'Auth',
        order: 10,
    },
    'OR3_BASIC_AUTH_BOOTSTRAP_EMAIL': {
        label: 'Basic Auth Bootstrap Email',
        description: 'Initial admin account email used on first boot of basic-auth',
        group: 'Auth',
        order: 11,
    },
    'OR3_BASIC_AUTH_BOOTSTRAP_PASSWORD': {
        label: 'Basic Auth Bootstrap Password',
        description: 'Initial admin account password used on first boot of basic-auth',
        group: 'Auth',
        order: 12,
    },

    // Sync
    'OR3_SYNC_ENABLED': {
        label: 'Enable Sync',
        description: 'Enable real-time data synchronization across devices',
        group: 'Sync',
        order: 1,
        valueType: 'boolean',
    },
    'OR3_CLOUD_SYNC_ENABLED': {
        label: 'Enable Sync (Alias)',
        description: 'Alias for OR3_SYNC_ENABLED used by the cloud install wizard',
        group: 'Sync',
        order: 1,
        valueType: 'boolean',
    },
    'OR3_SYNC_PROVIDER': {
        label: 'Sync Provider',
        description: 'Backend provider for data synchronization (e.g., convex, local)',
        group: 'Sync',
        order: 2,
    },
    'VITE_CONVEX_URL': {
        label: 'Convex URL',
        description: 'Convex backend URL for sync and storage services',
        group: 'Sync',
        order: 3,
    },
    'CONVEX_SELF_HOSTED_ADMIN_KEY': {
        label: 'Convex Admin Key',
        description: 'Server-side Convex admin key for super admin dashboard access',
        group: 'Sync',
        order: 4,
    },
    'OR3_SQLITE_DB_PATH': {
        label: 'SQLite DB Path',
        description: 'Path to the SQLite database file used by the sqlite sync provider',
        group: 'Sync',
        order: 5,
    },
    'OR3_SQLITE_DRIVER': {
        label: 'SQLite Runtime',
        description: 'Native SQLite runtime: better-sqlite3, Bun, Turso/libSQL, or Cloudflare D1',
        group: 'Sync',
        order: 5,
    },
    'OR3_SQLITE_TURSO_URL': {
        label: 'Turso Database URL',
        description: 'Remote libSQL/Turso database URL used by the Turso runtime',
        group: 'Sync',
        order: 5,
    },
    'OR3_SQLITE_TURSO_AUTH_TOKEN': {
        label: 'Turso Auth Token',
        description: 'Server-side authentication token for the Turso database',
        group: 'Sync',
        order: 5,
    },
    'OR3_SQLITE_D1_BINDING': {
        label: 'Cloudflare D1 Binding',
        description: 'D1 binding name from the Cloudflare Worker configuration',
        group: 'Sync',
        order: 5,
    },
    'OR3_SQLITE_PRAGMA_JOURNAL_MODE': {
        label: 'SQLite Journal Mode',
        description: 'PRAGMA journal_mode value for sqlite sync provider (recommended: WAL)',
        group: 'Sync',
        order: 6,
    },
    'OR3_SQLITE_PRAGMA_SYNCHRONOUS': {
        label: 'SQLite Synchronous',
        description: 'PRAGMA synchronous value for sqlite sync provider (recommended: NORMAL)',
        group: 'Sync',
        order: 7,
    },
    'OR3_SQLITE_ALLOW_IN_MEMORY': {
        label: 'SQLite Allow In Memory',
        description: 'Allow sqlite sync provider to use an in-memory DB in non-test environments',
        group: 'Sync',
        order: 8,
        valueType: 'boolean',
    },
    'OR3_SQLITE_STRICT': {
        label: 'SQLite Strict Mode',
        description: 'Reject in-memory sqlite DB configuration when true',
        group: 'Sync',
        order: 9,
        valueType: 'boolean',
    },

    // Storage
    'OR3_STORAGE_ENABLED': {
        label: 'Enable Cloud Storage',
        description: 'Enable cloud storage for file uploads and attachments',
        group: 'Storage',
        order: 1,
        valueType: 'boolean',
    },
    'OR3_CLOUD_STORAGE_ENABLED': {
        label: 'Enable Cloud Storage (Alias)',
        description: 'Alias for OR3_STORAGE_ENABLED used by the cloud install wizard',
        group: 'Storage',
        order: 1,
        valueType: 'boolean',
    },
    'NUXT_PUBLIC_STORAGE_PROVIDER': {
        label: 'Storage Provider',
        description: 'Backend provider for cloud file storage (e.g., convex, local)',
        group: 'Storage',
        order: 2,
    },
    'OR3_STORAGE_ALLOWED_MIME_TYPES': {
        label: 'Allowed MIME Types',
        description: 'Comma-separated allowlist for upload MIME types',
        group: 'Storage',
        order: 3,
    },
    'OR3_STORAGE_ALLOW_ANY_FILE_TYPE': {
        label: 'Allow Any File Type',
        description:
            'Permit authenticated workspace writers to upload MIME types outside the allowlist',
        group: 'Storage',
        order: 4,
        valueType: 'boolean',
    },
    'OR3_STORAGE_WORKSPACE_QUOTA_BYTES': {
        label: 'Workspace Storage Quota (Bytes)',
        description: 'Optional per-workspace storage quota in bytes',
        group: 'Storage',
        order: 5,
        valueType: 'number',
    },
    'OR3_STORAGE_GC_RETENTION_SECONDS': {
        label: 'Storage GC Retention (Seconds)',
        description: 'Default retention window used by storage GC',
        group: 'Storage',
        order: 6,
        valueType: 'number',
    },
    'OR3_STORAGE_GC_COOLDOWN_MS': {
        label: 'Storage GC Cooldown (ms)',
        description: 'Cooldown period between manual storage GC runs',
        group: 'Storage',
        order: 7,
        valueType: 'number',
    },
    'OR3_MAX_FILE_SIZE_BYTES': {
        label: 'Max Local File Size',
        description: 'Maximum file size for local uploads in bytes (e.g., 10485760 for 10MB)',
        group: 'Storage',
        order: 8,
        valueType: 'number',
    },
    'OR3_MAX_CLOUD_FILE_SIZE_BYTES': {
        label: 'Max Cloud File Size',
        description: 'Maximum file size for cloud uploads in bytes',
        group: 'Storage',
        order: 9,
        valueType: 'number',
    },
    'OR3_MAX_FILES_PER_MESSAGE': {
        label: 'Max Files Per Message',
        description: 'Maximum number of files that can be attached to a single message',
        group: 'Storage',
        order: 10,
        valueType: 'number',
    },
    'OR3_LOCAL_STORAGE_QUOTA_MB': {
        label: 'Local Storage Quota (MB)',
        description: 'Maximum local storage quota in megabytes for browser storage',
        group: 'Storage',
        order: 11,
        valueType: 'number',
    },
    'OR3_STORAGE_FS_ROOT': {
        label: 'FS Storage Root',
        description: 'Absolute path used by the filesystem storage provider for blob data',
        group: 'Storage',
        order: 12,
    },
    'OR3_STORAGE_FS_TOKEN_SECRET': {
        label: 'FS Storage Token Secret',
        description: 'Signing secret used by filesystem storage presigned URL tokens',
        group: 'Storage',
        order: 13,
    },
    'OR3_STORAGE_FS_URL_TTL_SECONDS': {
        label: 'FS Storage URL TTL',
        description: 'Presigned URL lifetime in seconds for filesystem storage',
        group: 'Storage',
        order: 14,
        valueType: 'number',
    },

    // UI & Branding
    'OR3_SITE_NAME': {
        label: 'Site Name',
        description: 'The name people see when they use your site.',
        group: 'UI & Branding',
        order: 1,
    },
    'OR3_SITE_DESCRIPTION': {
        label: 'Site Description',
        description: 'A short introduction to your site.',
        group: 'UI & Branding',
        order: 2,
    },
    'OR3_LOGO_URL': {
        label: 'Logo image link',
        description: 'A link to the image used as your site logo.',
        group: 'UI & Branding',
        order: 3,
    },
    'OR3_FAVICON_URL': {
        label: 'Browser tab icon link',
        description: 'A link to the small icon shown on browser tabs.',
        group: 'UI & Branding',
        order: 4,
    },
    'OR3_DEFAULT_THEME': {
        label: 'Site default theme',
        description: 'The starting theme for users who have not chosen one. Choose one of the themes included in your installation.',
        group: 'UI & Branding',
        order: 5,
    },
    'OR3_DISABLED_THEMES': {
        label: 'Hidden themes',
        description: 'Choose themes to hide from the theme picker. Keep the site default available.',
        group: 'UI & Branding',
        order: 6,
    },
    'OR3_DEFAULT_PANE_COUNT': {
        label: 'Starting chat panels',
        description: 'How many chat panels open side by side for a new workspace. Choose 1 to 4. Custom workspace layouts and small screens may show fewer.',
        group: 'UI & Branding',
        order: 6,
        valueType: 'number',
    },
    'OR3_MAX_PANES': {
        label: 'Maximum chat panels',
        description: 'The most chat panels someone can open side by side. Choose 1 to 8. Custom workspace layouts may allow fewer.',
        group: 'UI & Branding',
        order: 7,
        valueType: 'number',
    },
    'OR3_SIDEBAR_COLLAPSED': {
        label: 'Start with the sidebar closed',
        description: 'Start with the navigation sidebar closed for people who have not chosen their own preference.',
        group: 'UI & Branding',
        order: 8,
        valueType: 'boolean',
    },
    'OR3_TERMS_URL': {
        label: 'Terms of service link',
        description: 'A link to the page that explains your terms of service.',
        group: 'UI & Branding',
        order: 9,
    },
    'OR3_PRIVACY_URL': {
        label: 'Privacy policy link',
        description: 'A link to the page that explains how you handle personal data.',
        group: 'UI & Branding',
        order: 10,
    },

    // Features
    'OR3_WORKFLOWS_ENABLED': {
        label: 'Workflows',
        description: 'Automate tasks with the Workflows plugin. The plugin must also be installed and enabled for the workspace.',
        group: 'Features',
        order: 1,
        valueType: 'boolean',
    },
    'OR3_WORKFLOWS_EDITOR': {
        label: 'Workflow editor',
        description: 'Build workflows by connecting steps visually. Requires the Workflows plugin.',
        group: 'Features',
        order: 2,
        valueType: 'boolean',
    },
    'OR3_WORKFLOWS_SLASH_COMMANDS': {
        label: 'Workflow shortcuts',
        description: 'Start a workflow by typing / in a chat. Requires the Workflows plugin.',
        group: 'Features',
        order: 3,
        valueType: 'boolean',
    },
    'OR3_WORKFLOWS_EXECUTION': {
        label: 'Run workflows',
        description: 'Let people run the workflows they create. Requires the Workflows plugin.',
        group: 'Features',
        order: 4,
        valueType: 'boolean',
    },
    'OR3_DOCUMENTS_ENABLED': {
        label: 'Documents',
        description: 'Create and edit documents alongside chats.',
        group: 'Features',
        order: 5,
        valueType: 'boolean',
    },
    'OR3_BACKUP_ENABLED': {
        label: 'Backups',
        description: 'Save a copy of a workspace and restore it later.',
        group: 'Features',
        order: 6,
        valueType: 'boolean',
    },
    'OR3_MENTIONS_ENABLED': {
        label: 'Chat references',
        description: 'Type @ in a chat to reference documents or other conversations.',
        group: 'Features',
        order: 7,
        valueType: 'boolean',
    },
    'OR3_MENTIONS_DOCUMENTS': {
        label: 'Document references',
        description: 'Reference a document in a chat. Requires Chat references and Documents.',
        group: 'Features',
        order: 8,
        valueType: 'boolean',
    },
    'OR3_MENTIONS_CONVERSATIONS': {
        label: 'Conversation references',
        description: 'Reference another conversation in a chat. Requires Chat references.',
        group: 'Features',
        order: 9,
        valueType: 'boolean',
    },
    'OR3_DASHBOARD_ENABLED': {
        label: 'Dashboard',
        description: 'Make the dashboard available in the app.',
        group: 'Features',
        order: 10,
        valueType: 'boolean',
    },

    // Limits & Security
    'OR3_ALLOWED_ORIGINS': {
        label: 'Allowed Origins',
        description: 'Comma-separated list of allowed CORS origins',
        group: 'Limits & Security',
        order: 1,
    },
    'OR3_FORCE_HTTPS': {
        label: 'Force HTTPS',
        description: 'Redirect all HTTP requests to HTTPS',
        group: 'Limits & Security',
        order: 2,
        valueType: 'boolean',
    },
    'OR3_TRUST_PROXY': {
        label: 'Trust Proxy',
        description: 'Trust proxy forwarded headers for client IP and host resolution',
        group: 'Limits & Security',
        order: 2,
        valueType: 'boolean',
    },
    'OR3_FORWARDED_FOR_HEADER': {
        label: 'Forwarded For Header',
        description: 'Header to treat as the canonical client IP',
        group: 'Limits & Security',
        order: 2,
    },
    'OR3_STRICT_CONFIG': {
        label: 'Strict Config Validation',
        description: 'Enable strict cloud config validation in non-production environments',
        group: 'Limits & Security',
        order: 2,
        valueType: 'boolean',
    },
    'OR3_LIMITS_ENABLED': {
        label: 'Enable Rate Limiting',
        description: 'Enable rate limiting for API requests',
        group: 'Limits & Security',
        order: 3,
        valueType: 'boolean',
    },
    'OR3_REQUESTS_PER_MINUTE': {
        label: 'Requests Per Minute',
        description: 'Maximum API requests allowed per minute per user',
        group: 'Limits & Security',
        order: 4,
        valueType: 'number',
    },
    'OR3_MAX_MESSAGES_PER_DAY': {
        label: 'Max Messages Per Day',
        description: 'Maximum messages a user can send per day',
        group: 'Limits & Security',
        order: 5,
        valueType: 'number',
    },
    'OR3_MAX_CONVERSATIONS': {
        label: 'Max Conversations',
        description: 'Maximum number of conversations per user',
        group: 'Limits & Security',
        order: 6,
        valueType: 'number',
    },
    'OR3_LIMITS_STORAGE_PROVIDER': {
        label: 'Rate Limit Storage Provider',
        description: 'Backend for rate-limit data: memory or Convex.',
        group: 'Limits & Security',
        order: 7,
    },
    'OR3_RATE_LIMIT_OVERRIDES_JSON': {
        label: 'Rate Limit Overrides (JSON)',
        description: 'JSON map of per-operation rate limit overrides',
        group: 'Limits & Security',
        order: 8,
    },

    // Background Processing
    'OR3_BACKGROUND_STREAMING_ENABLED': {
        label: 'Enable Background Streaming',
        description: 'Enable background job processing for AI streaming',
        group: 'Background Processing',
        order: 1,
        valueType: 'boolean',
    },
    'OR3_BACKGROUND_STREAMING_PROVIDER': {
        label: 'Background Job Provider',
        description: 'Backend provider for background job processing',
        group: 'Background Processing',
        order: 2,
    },
    'OR3_BACKGROUND_MAX_JOBS': {
        label: 'Max Concurrent Jobs',
        description: 'Maximum number of background jobs running concurrently',
        group: 'Background Processing',
        order: 3,
        valueType: 'number',
    },
    'OR3_BACKGROUND_MAX_JOBS_PER_USER': {
        label: 'Max Concurrent Jobs Per User',
        description: 'Maximum concurrent background jobs allowed per user',
        group: 'Background Processing',
        order: 4,
        valueType: 'number',
    },
    'OR3_BACKGROUND_JOB_TIMEOUT': {
        label: 'Job Timeout (seconds)',
        description: 'Timeout for background jobs in seconds',
        group: 'Background Processing',
        order: 5,
        valueType: 'number',
    },
    'OR3_BACKGROUND_ENCRYPTION_KEY': {
        label: 'Background Encryption Key',
        description:
            'Runtime-only secret (at least 32 characters) used to encrypt resumable job credentials',
        group: 'Background Processing',
        order: 6,
    },

    // Admin
    'OR3_ADMIN_BASE_PATH': {
        label: 'Admin Base Path',
        description: 'Alias URL path for admin panel (redirects to /admin)',
        group: 'Admin',
        order: 1,
    },
    'OR3_ADMIN_ALLOWED_HOSTS': {
        label: 'Admin Allowed Hosts',
        description: 'Comma-separated list of hosts allowed to access admin panel',
        group: 'Admin',
        order: 2,
    },
    'OR3_ADMIN_ALLOW_RESTART': {
        label: 'Allow Server Restart',
        description: 'Enable the server restart button in admin panel (use with caution)',
        group: 'Admin',
        order: 3,
        valueType: 'boolean',
    },
    'OR3_ADMIN_ALLOW_REBUILD': {
        label: 'Allow Rebuild & Restart',
        description: 'Enable the rebuild & restart button in admin panel (use with caution)',
        group: 'Admin',
        order: 4,
        valueType: 'boolean',
    },
    'OR3_ADMIN_REBUILD_COMMAND': {
        label: 'Rebuild Command',
        description: 'Command to execute when rebuilding (e.g., "bun run build")',
        group: 'Admin',
        order: 5,
    },
    'OR3_DISABLE_NON_CORE_PLUGINS': {
        label: 'Disable Non-Core Plugins (Safe Mode)',
        description: 'Boot-time recovery switch that prevents non-core plugin discovery and execution',
        group: 'Admin',
        order: 6,
        valueType: 'boolean',
    },
    'OR3_PLUGIN_RUNTIME_SHADOW_ENABLED': {
        label: 'Plugin Runtime Shadow Observer',
        description: 'Observe V1 plugin outcomes without controlling imports, registration, or cleanup',
        group: 'Admin',
        order: 7,
        valueType: 'boolean',
    },
    'OR3_ADMIN_EXTENSION_MAX_ZIP_BYTES': {
        label: 'Max Extension Zip Size',
        description: 'Maximum size for uploaded extension ZIP files in bytes',
        group: 'Admin',
        order: 8,
        valueType: 'number',
    },
    'OR3_ADMIN_EXTENSION_MAX_FILES': {
        label: 'Max Files Per Extension',
        description: 'Maximum number of files allowed in an extension package',
        group: 'Admin',
        order: 9,
        valueType: 'number',
    },
    'OR3_ADMIN_EXTENSION_MAX_TOTAL_BYTES': {
        label: 'Max Total Extension Size',
        description: 'Maximum total size of all files in an extension package',
        group: 'Admin',
        order: 10,
        valueType: 'number',
    },
    'OR3_ADMIN_EXTENSION_ALLOWED_EXTENSIONS': {
        label: 'Allowed File Extensions',
        description: 'Comma-separated list of allowed file extensions in plugins (e.g., .js,.ts,.vue)',
        group: 'Admin',
        order: 11,
    },

    // External Services
    'OPENROUTER_API_KEY': {
        label: 'OpenRouter API Key',
        description: 'API key for OpenRouter AI model access',
        group: 'External Services',
        order: 1,
    },
    'OR3_OPENROUTER_BASE_URL': {
        label: 'OpenRouter Base URL',
        description: 'Base URL for OpenRouter-compatible API requests',
        group: 'External Services',
        order: 2,
    },
    'OR3_OPENROUTER_ALLOW_USER_OVERRIDE': {
        label: 'Allow User API Key Override',
        description: 'Allow users to provide their own OpenRouter API keys',
        group: 'External Services',
        order: 3,
        valueType: 'boolean',
    },
    'OR3_OPENROUTER_REQUIRE_USER_KEY': {
        label: 'Require User API Key',
        description: 'Require users to provide their own OpenRouter API keys (ignore instance key)',
        group: 'External Services',
        order: 4,
        valueType: 'boolean',
    },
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
