import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Every accepted field has a type. Legacy settings also have an env name and
// their destinations in Nuxt's prebuilt runtime configuration.
const fields = new Map();
const integer = (minimum = 1, maximum = Number.MAX_SAFE_INTEGER) => ({ type: 'integer', minimum, maximum });
const bool = { type: 'boolean' };
const string = { type: 'string' };
const strings = { type: 'array', items: { type: 'string', minLength: 1, pattern: '^[^,]+$' } };
function field(path, schema, env, runtime = [], encode = String) {
    fields.set(path, { schema, env, runtime, encode });
}

for (const [name, variable, extra] of [
    ['name', 'SITE_NAME', 'APP_NAME'],
    ['logoUrl', 'LOGO_URL', 'LOGO_URL'],
    ['description', 'SITE_DESCRIPTION'],
    ['faviconUrl', 'FAVICON_URL'],
]) {
    const key = name.replace(/[A-Z]/g, (c) => '_' + c).toUpperCase();
    field('site.' + name, string, 'OR3_' + variable, [
        'PUBLIC_OR3_SITE_' + key,
        ...(extra ? ['BRANDING_' + extra, 'PUBLIC_BRANDING_' + extra] : []),
    ]);
}
for (const kind of ['terms', 'privacy']) {
    const key = kind.toUpperCase() + '_URL';
    field('site.links.' + kind + 'Url', string, 'OR3_' + key, [
        'LEGAL_' + key,
        'PUBLIC_LEGAL_' + key,
        'PUBLIC_OR3_LEGAL_' + key,
    ]);
}
for (const [path, variable, feature] of [
    ['backup', 'BACKUP_ENABLED', 'BACKUP_ENABLED'],
    ['dashboard', 'DASHBOARD_ENABLED', 'DASHBOARD_ENABLED'],
    ['documents', 'DOCUMENTS_ENABLED', 'DOCUMENTS_ENABLED'],
    ['workspaceTabs', 'WORKSPACE_TABS_ENABLED', 'WORKSPACE_TABS_ENABLED'],
    ['mentions.enabled', 'MENTIONS_ENABLED', 'MENTIONS_ENABLED'],
    ['mentions.documents', 'MENTIONS_DOCUMENTS', 'MENTIONS_DOCUMENTS'],
    ['mentions.conversations', 'MENTIONS_CONVERSATIONS', 'MENTIONS_CONVERSATIONS'],
    ['workflows.enabled', 'WORKFLOWS_ENABLED', 'WORKFLOWS_ENABLED'],
    ['workflows.editor', 'WORKFLOWS_EDITOR', 'WORKFLOWS_EDITOR'],
    ['workflows.slashCommands', 'WORKFLOWS_SLASH_COMMANDS', 'WORKFLOWS_SLASH_COMMANDS'],
    ['workflows.execution', 'WORKFLOWS_EXECUTION', 'WORKFLOWS_EXECUTION'],
])
    field('features.' + path, bool, 'OR3_' + variable, [
        'PUBLIC_FEATURES_' + feature,
        ...(feature.startsWith('WORKFLOWS_') ? ['PUBLIC_PLUGIN_SETTING_DEFAULTS_OR3_' + feature] : []),
    ]);

field('workspaceDefaults.appearance.theme', string, 'OR3_DEFAULT_THEME', [
    'PUBLIC_OR3_SITE_DEFAULT_THEME',
    'BRANDING_DEFAULT_THEME',
    'PUBLIC_BRANDING_DEFAULT_THEME',
]);
field(
    'workspaceDefaults.appearance.hiddenThemes',
    strings,
    'OR3_DISABLED_THEMES',
    ['PUBLIC_OR3_SITE_DISABLED_THEMES', 'BRANDING_DISABLED_THEMES', 'PUBLIC_BRANDING_DISABLED_THEMES'],
    (v) => v.join(','),
);
field('workspaceDefaults.appearance.sidebarCollapsed', bool, 'OR3_SIDEBAR_COLLAPSED', [
    'PUBLIC_OR3_UI_SIDEBAR_COLLAPSED_BY_DEFAULT',
]);
field('workspaceDefaults.navigation.initialPaneCount', integer(1, 4), 'OR3_DEFAULT_PANE_COUNT', [
    'PUBLIC_OR3_UI_DEFAULT_PANE_COUNT',
]);
field('workspaceDefaults.navigation.maxPanes', integer(1, 8), 'OR3_MAX_PANES', ['PUBLIC_OR3_UI_MAX_PANES']);
const mib = (maximum) => ({ type: 'number', exclusiveMinimum: 0, maximum, multipleOf: 1 / 1048576 });
field(
    'files.uploads.localMaxMiB',
    mib(50),
    'OR3_MAX_FILE_SIZE_BYTES',
    ['PUBLIC_OR3_LIMITS_MAX_FILE_SIZE_BYTES'],
    (n) => String(n * 1048576),
);
field(
    'files.uploads.cloudMaxMiB',
    mib(1024),
    'OR3_MAX_CLOUD_FILE_SIZE_BYTES',
    ['PUBLIC_OR3_LIMITS_MAX_CLOUD_FILE_SIZE_BYTES'],
    (n) => String(n * 1048576),
);
field('files.uploads.allowAnyFileType', bool, 'OR3_STORAGE_ALLOW_ANY_FILE_TYPE', [
    'STORAGE_ALLOW_ANY_FILE_TYPE',
    'PUBLIC_STORAGE_ALLOW_ANY_FILE_TYPE',
]);
field(
    'files.uploads.allowedMimeTypes',
    strings,
    'OR3_STORAGE_ALLOWED_MIME_TYPES',
    ['STORAGE_ALLOWED_MIME_TYPES'],
    (v) => v.join(','),
);
for (const [path, key, dest] of [
    ['workspaceQuotaBytes', 'WORKSPACE_QUOTA_BYTES', 'STORAGE_WORKSPACE_QUOTA_BYTES'],
    ['gcRetentionSeconds', 'GC_RETENTION_SECONDS', 'STORAGE_GC_RETENTION_SECONDS'],
    ['gcCooldownMs', 'GC_COOLDOWN_MS', 'STORAGE_GC_COOLDOWN_MS'],
    ['capacityWarningPercent', 'CAPACITY_WARNING_PERCENT', 'PUBLIC_STORAGE_CAPACITY_WARNING_PERCENT'],
    ['capacityCriticalPercent', 'CAPACITY_CRITICAL_PERCENT', 'PUBLIC_STORAGE_CAPACITY_CRITICAL_PERCENT'],
])
    field(
        'files.storage.' + path,
        integer(path.startsWith('gc') ? 0 : 1, path.endsWith('Percent') ? 100 : Number.MAX_SAFE_INTEGER),
        'OR3_STORAGE_' + key,
        [dest],
    );
field('files.storage.localWarningMiB', integer(), 'OR3_LOCAL_STORAGE_QUOTA_MB', [
    'PUBLIC_OR3_LIMITS_LOCAL_STORAGE_QUOTA_MB',
]);
field('chat.attachments.maxFilesPerMessage', integer(), 'OR3_MAX_FILES_PER_MESSAGE', [
    'PUBLIC_OR3_LIMITS_MAX_FILES_PER_MESSAGE',
]);
field('chat.generation.maxGeneratedImages', integer(0, 24), 'OR3_CHAT_GENERATED_IMAGES', [
    'PUBLIC_CHAT_GENERATED_IMAGES',
]);
field(
    'chat.generation.maxToolRounds',
    { ...integer(1, 100), type: ['integer', 'null'] },
    'OR3_CHAT_TOOL_ITERATIONS',
    ['PUBLIC_CHAT_TOOL_ITERATIONS'],
    (n) => String(n ?? 0),
);
for (const [path, env, dest, schema] of [
    ['enabled', 'LIMITS_ENABLED', 'ENABLED', bool],
    ['requestsPerMinutePerUser', 'REQUESTS_PER_MINUTE', 'REQUESTS_PER_MINUTE', integer()],
    [
        'maxConversationsPerUser',
        'MAX_CONVERSATIONS',
        'MAX_CONVERSATIONS',
        { ...integer(), type: ['integer', 'null'] },
    ],
    [
        'maxMessagesPerUserPerDay',
        'MAX_MESSAGES_PER_DAY',
        'MAX_MESSAGES_PER_DAY',
        { ...integer(), type: ['integer', 'null'] },
    ],
])
    field('quotas.' + path, schema, 'OR3_' + env, ['LIMITS_' + dest, 'PUBLIC_LIMITS_' + dest], (v) =>
        String(v ?? 0),
    );
const operation = {
    type: 'object',
    properties: { windowMs: integer(), maxRequests: integer() },
    additionalProperties: false,
};
field(
    'quotas.operationRateLimits',
    { type: 'object', additionalProperties: operation },
    'OR3_RATE_LIMIT_OVERRIDES_JSON',
    ['LIMITS_OPERATION_RATE_LIMITS'],
    JSON.stringify,
);
for (const [path, key, targets, schema] of [
    ['baseUrl', 'BASE_URL', ['OPENROUTER_BASE_URL', 'PUBLIC_OPEN_ROUTER_BASE_URL'], string],
    [
        'allowUserKeyOverride',
        'ALLOW_USER_OVERRIDE',
        ['OPENROUTER_ALLOW_USER_OVERRIDE', 'PUBLIC_OPEN_ROUTER_ALLOW_USER_OVERRIDE'],
        bool,
    ],
    [
        'requireUserKey',
        'REQUIRE_USER_KEY',
        ['OPENROUTER_REQUIRE_USER_KEY', 'PUBLIC_OPEN_ROUTER_REQUIRE_USER_KEY'],
        bool,
    ],
])
    field('ai.providers.openRouter.' + path, schema, 'OR3_OPENROUTER_' + key, targets);
field('ai.providers.openAi.baseUrl', string, 'OR3_OPENAI_BASE_URL', ['OPENAI_BASE_URL']);
for (const [path, key, schema] of [
    ['enabled', 'STREAMING_ENABLED', bool],
    ['maxConcurrentJobs', 'MAX_JOBS', integer()],
    ['maxConcurrentJobsPerUser', 'MAX_JOBS_PER_USER', integer()],
    ['maxConcurrentJobsPerWorkspace', 'MAX_JOBS_PER_WORKSPACE', integer()],
    ['jobTimeoutSeconds', 'JOB_TIMEOUT', integer()],
])
    field('backgroundJobs.' + path, schema, 'OR3_BACKGROUND_' + key);
for (const [name, key] of [
    ['maxPerUser', 'MAX_PER_USER'],
    ['adminMax', 'ADMIN_MAX'],
    ['rateLimitPerMinute', 'RATE_LIMIT_PER_MINUTE'],
    ['deliveryTimeoutMs', 'DELIVERY_TIMEOUT_MS'],
    ['maxRetryHours', 'MAX_RETRY_HOURS'],
    ['logRetentionHours', 'LOG_RETENTION_HOURS'],
])
    field('integrations.webhooks.' + name, integer(), 'OR3_WEBHOOKS_' + key, ['WEBHOOKS_' + key]);

// New policies are scoped to the consumers that need them.
const groups = {
    'workspaceDefaults.navigation': ['recentProjects', 'recentlyClosedTabs'],
    'workspaceDefaults.composer': ['largePasteThresholdWords'],
    'workspaceDefaults.search': [
        'paletteResultsPerSource',
        'paletteTotalResults',
        'mentionResultsPerGroup',
        'modelSearchPageSize',
    ],
    'files.indexing': ['workspaceTextPrefixKiB', 'projectPdfMaxPages', 'projectExtractedTextMaxMiB'],
    'files.transfers': ['maxAttempts', 'maxRetryDelaySeconds'],
    'chat.attachments': ['maxModelImagesPerRequest'],
    'chat.generation': ['defaultReplyMaxTokens'],
    'chat.draftRecovery': ['maxSerializedChars', 'maxJournalChars', 'maxVersionsPerAccount'],
    'ai.providers.openRouter': ['responseHeadersTimeoutMs', 'streamIdleTimeoutMs'],
    ai: ['toolSelectionTimeoutMs'],
    'documents.history': ['recentRevisions', 'dailySnapshotDays', 'budgetMiBPerDocument'],
    'documents.ai': ['maxAttachments', 'maxQuickActions'],
    'documents.autocomplete': ['debounceMs', 'timeoutMs'],
    'projects.memory': ['maxEntriesPerProject', 'manualContextKiB', 'automaticContextEntries'],
    backgroundJobs: ['admissionTimeoutMs'],
    'integrations.connectors': [
        'maxPerWorkspace',
        'maxToolsPerConnector',
        'maxUploadMiB',
        'discoveryTimeoutMs',
        'actionTimeoutMs',
        'approvalWaitSeconds',
    ],
    'integrations.webhooks': ['maxConcurrentDeliveries', 'messagePreviewMaxChars'],
    'operations.backups': ['keepPerCategory'],
    'operations.diagnostics': ['chatReportMaxCount', 'chatReportRetentionDays'],
    'operations.deadlines': ['startupHealthSeconds', 'updateSeconds'],
};
for (const [group, names] of Object.entries(groups)) {
    for (const name of names) field(group + '.' + name, integer());
}
for (const role of ['chat', 'document', 'fast', 'openRouterDecision'])
    field('ai.defaultModels.' + role, { type: 'string', minLength: 1, maxLength: 200 });
field('workspaceDefaults.composer.desktopEnterBehavior', { type: 'string', enum: ['send', 'newline'] });
field('workspaceDefaults.composer.branchMode', { type: 'string', enum: ['copy', 'reference'] });

for (const [name, key] of [
    ['redirectUri', 'REDIRECT_URI'],
    ['clientId', 'CLIENT_ID'],
    ['authUrl', 'AUTH_URL'],
]) {
    field('ai.providers.openRouter.oauth.' + name, string, 'NUXT_PUBLIC_OPENROUTER_' + key, [
        'PUBLIC_OPEN_ROUTER_' + key,
    ]);
}
field('integrations.webhooks.enabled', bool, 'OR3_WEBHOOKS_ENABLED');
field('operations.retention.deletedWorkspaceDays', integer(0), 'OR3_ADMIN_DELETED_WORKSPACE_RETENTION_DAYS', [
    'ADMIN_AUTH_DELETED_WORKSPACE_RETENTION_DAYS',
]);
for (const [name, key] of [
    ['maxZipBytes', 'MAX_ZIP_BYTES'],
    ['maxFiles', 'MAX_FILES'],
    ['maxTotalBytes', 'MAX_TOTAL_BYTES'],
]) {
    field('operations.pluginArchives.' + name, integer(), 'OR3_ADMIN_EXTENSION_' + key, [
        'ADMIN_EXTENSION_' + key,
    ]);
}
field(
    'operations.pluginArchives.allowedExtensions',
    strings,
    'OR3_ADMIN_EXTENSION_ALLOWED_EXTENSIONS',
    ['ADMIN_EXTENSION_ALLOWED_EXTENSIONS'],
    (v) => v.join(','),
);
field('operations.deadlines.shutdownMs', integer(1000, 15000), 'OR3_SHUTDOWN_TIMEOUT_MS', [
    'SHUTDOWN_TIMEOUT_MS',
]);
field('workspaceDefaults.search.mentionContextBytes', integer());
field('files.previews.searchThumbnailMaxMiB', integer(1, 1024));
field('files.transfers.maxDeadlineMinutes', integer(1, 59));
field('files.transfers.initialDeadlineMinutes', integer(1, 59));
field('chat.attachments.remoteImageMaxMiB', integer(1, 1024));
field('chat.attachments.remoteImageTimeoutMs', integer());
field('chat.generation.generatedImageMaxMiB', integer(1, 1024));
field('files.indexing.projectInputMaxMiB', integer(1, 1024));
field('files.indexing.projectTimeoutMs', integer());
field('chat.attachments.maxCloudReferenceMiB', integer(1, 1024));
field('chat.generation.maxRequestBodyMiB', integer(1, 1024));
fields.get('ai.defaultModels.openRouterDecision').schema = {
    type: 'string',
    maxLength: 128,
    pattern: String.raw`^~?[\w.-]+/[\w.-]+(?::free)?$`,
};
fields.get('ai.defaultModels.fast').schema = {
    type: 'string',
    maxLength: 200,
    pattern: String.raw`^(?:@openai/[\w.-]+|[\w.~/-]+(?::free)?(?::(?:nitro|floor))?)$`,
};
for (const path of ['ai.providers.openRouter.baseUrl', 'ai.providers.openAi.baseUrl']) {
    fields.get(path).schema = {
        type: 'string',
        format: 'uri',
        pattern: '^https?://[^/@?#]+(:[0-9]+)?(/[^?#]*)?$',
    };
}
for (const [path, spec] of fields) {
    if (spec.schema.type === 'integer' && spec.schema.maximum === Number.MAX_SAFE_INTEGER) {
        if (path.endsWith('Ms')) spec.schema.maximum = 2147483647;
        if (path.endsWith('Seconds')) spec.schema.maximum = 2147483;
    }
}
const object = () => ({ type: 'object', properties: Object.create(null), additionalProperties: false });
export const operatorSchema = object();
operatorSchema.$schema = 'https://json-schema.org/draft/2020-12/schema';
operatorSchema.title = 'OR3 operator settings';
operatorSchema.description =
    'Set only the values you want to override. Credentials belong in the deployment environment or vault.';
operatorSchema.required = ['schemaVersion'];
operatorSchema.properties.schemaVersion = { const: 1 };
operatorSchema.properties.$schema = string;
for (const [path, { schema }] of fields) {
    const keys = path.split('.');
    const leaf = keys.pop();
    let parent = operatorSchema;
    for (const key of keys) parent = parent.properties[key] ??= object();
    parent.properties[leaf] = { ...schema };
    if (fields.get(path).env)
        parent.properties[leaf].description = 'Environment override: ' + fields.get(path).env;
}

const descriptions = {
    site: 'Branding and legal links.',
    features: 'Availability of installed features.',
    workspaceDefaults: 'Starting choices for navigation, appearance, searches, and the composer.',
    files: 'Upload acceptance, local storage, indexing and transfer retries.',
    chat: 'Attachment handling, generation and unsent draft recovery.',
    ai: 'Model defaults by task, provider endpoints and request deadlines.',
    documents: 'Revision retention, editor AI and autocomplete.',
    projects: 'Project memory and context budgets.',
    quotas: 'Instance usage limits and per-operation rate limits.',
    backgroundJobs: 'Resource limits for background generation.',
    integrations: 'Connector and webhook limits.',
    operations: 'Managed backups, diagnostic retention, plugin archives and process deadlines.',
    'files.uploads.localMaxMiB':
        'Maximum size of a locally stored original in MiB. Default 20. The local file format supports up to 50.',
    'files.uploads.cloudMaxMiB':
        'Default upload limit for a Cloud workspace in MiB. Default 100. A saved workspace file policy takes precedence.',
    'files.storage.localWarningMiB':
        'Show a warning when a local write would take estimated browser usage above this many MiB.',
    'chat.attachments.maxModelImagesPerRequest':
        'Maximum images sent to the model across conversation history. Default 5.',
    'chat.attachments.maxCloudReferenceMiB':
        'Largest original eligible for a filesystem attachment reference. Larger originals use the inline path. Default 16 MiB.',
    'chat.generation.maxRequestBodyMiB':
        'Maximum JSON bytes in MiB for the model proxy, including expanded attachments. Default 128.',
    'chat.generation.maxToolRounds': 'Maximum tool rounds. Set null for the existing unlimited policy.',
    'operations.backups.keepPerCategory':
        'Verified automatic backups to retain per category, in addition to protected recovery points. Default 5.',
    'site.name':
        'App name shown to users.',
    'site.logoUrl':
        'Image URL for the site logo.',
    'site.description':
        'Short description used in site metadata.',
    'site.faviconUrl':
        'Image URL for the browser tab icon.',
    'site.links.termsUrl':
        'Public link to the site\'s terms of service.',
    'site.links.privacyUrl':
        'Public link to the site\'s privacy policy.',
    'features.backup':
        'Show the backup dashboard for workspace data.',
    'features.dashboard':
        'Enable the application dashboard.',
    'features.documents':
        'Enable the document editor.',
    'features.workspaceTabs':
        'Enable workspace tabs.',
    'features.mentions.enabled':
        'Enable references using @ in chat.',
    'features.mentions.documents':
        'Include documents among the available mention sources when document references are enabled.',
    'features.mentions.conversations':
        'Include conversations among the available chat mention sources.',
    'features.workflows.enabled':
        'Enable workflow features when the Workflows plugin is installed.',
    'features.workflows.editor':
        'Make the workflow editor available.',
    'features.workflows.slashCommands':
        'Allow workflow shortcuts in the chat composer.',
    'features.workflows.execution':
        'Allow users to run workflows.',
    'workspaceDefaults.appearance.theme':
        'Bundled theme ID for users who have yet to choose a theme.',
    'workspaceDefaults.appearance.hiddenThemes':
        'Bundled theme IDs to hide from the theme picker.',
    'workspaceDefaults.appearance.sidebarCollapsed':
        'Start with the sidebar collapsed until the user saves a preference.',
    'workspaceDefaults.navigation.initialPaneCount':
        'Number of panes in a new Standard layout, subject to screen size and the pane limit.',
    'workspaceDefaults.navigation.maxPanes':
        'Maximum number of panes in a workspace layout.',
    'workspaceDefaults.navigation.recentProjects':
        'Number of recent projects shown on the sidebar home page.',
    'workspaceDefaults.navigation.recentlyClosedTabs':
        'Maximum number of closed tabs kept for reopening.',
    'workspaceDefaults.composer.largePasteThresholdWords':
        'At this word count, the chat composer treats pasted text as a large text block.',
    'workspaceDefaults.composer.desktopEnterBehavior':
        'Choose whether Enter sends the message or inserts a newline on desktop.',
    'workspaceDefaults.composer.branchMode':
        'Initial choice in the branch dialog. Choose copy or reference.',
    'workspaceDefaults.search.paletteResultsPerSource':
        'Maximum command palette results from any one search source.',
    'workspaceDefaults.search.paletteTotalResults':
        'Maximum results across all command palette sources.',
    'workspaceDefaults.search.mentionResultsPerGroup':
        'Maximum suggestions shown for each mention source.',
    'workspaceDefaults.search.modelSearchPageSize':
        'Maximum model matches returned by a search.',
    'workspaceDefaults.search.mentionContextBytes':
        'Maximum bytes of text included in the model context for a resolved mention.',
    'files.uploads.allowAnyFileType':
        'Allow Cloud uploads beyond the configured MIME type list.',
    'files.uploads.allowedMimeTypes':
        'MIME types accepted for Cloud uploads when allowAnyFileType is false.',
    'files.storage.workspaceQuotaBytes':
        'Storage allowance in bytes for a Cloud workspace.',
    'files.storage.gcRetentionSeconds':
        'Retention window in seconds for Cloud storage garbage collection.',
    'files.storage.gcCooldownMs':
        'Minimum time in milliseconds between manual garbage collection runs for a workspace.',
    'files.storage.capacityWarningPercent':
        'Show a warning at this percentage of measured host storage capacity. Set it below the critical threshold.',
    'files.storage.capacityCriticalPercent':
        'Show a critical alert at this percentage of measured host storage capacity.',
    'files.indexing.workspaceTextPrefixKiB':
        'How much of the beginning of a text file to index for workspace search, in KiB.',
    'files.indexing.projectPdfMaxPages':
        'Maximum pages to extract from one project PDF.',
    'files.indexing.projectExtractedTextMaxMiB':
        'Maximum extracted text retained per project source, in MiB.',
    'files.indexing.projectInputMaxMiB':
        'Largest project file to attempt text extraction on, in MiB.',
    'files.indexing.projectTimeoutMs':
        'Time allowed in milliseconds for a project document extraction attempt.',
    'files.transfers.maxAttempts':
        'Number of failed attempts before a queued file transfer is marked failed.',
    'files.transfers.maxRetryDelaySeconds':
        'Maximum backoff in seconds between file transfer attempts.',
    'files.transfers.maxDeadlineMinutes':
        'Upper bound in minutes on the transfer deadline as file size increases.',
    'files.transfers.initialDeadlineMinutes':
        'Starting transfer allowance in minutes, before adding time for file size.',
    'files.previews.searchThumbnailMaxMiB':
        'Largest image to decode for a search thumbnail, in MiB.',
    'chat.attachments.maxFilesPerMessage':
        'Maximum files a user can attach to a single chat message.',
    'chat.attachments.remoteImageMaxMiB':
        'Largest externally referenced image to fetch while building a model request, in MiB.',
    'chat.attachments.remoteImageTimeoutMs':
        'Time allowed in milliseconds to fetch a remote input image or a generated image.',
    'chat.generation.maxGeneratedImages':
        'Instance limit on generated images for a chat generation. A workspace can set a lower limit.',
    'chat.generation.defaultReplyMaxTokens':
        'Reply token allowance when the request leaves it unspecified. Model and route limits still apply.',
    'chat.generation.generatedImageMaxMiB':
        'Largest individual generated image the client will decode or download, in MiB.',
    'chat.draftRecovery.maxSerializedChars':
        'Maximum serialized length in characters for a persisted workspace tab draft.',
    'chat.draftRecovery.maxJournalChars':
        'Maximum serialized characters in one tab’s recovery journal entry.',
    'chat.draftRecovery.maxVersionsPerAccount':
        'Maximum saved recovery versions per account before saving a new version requires freeing space.',
    'quotas.enabled':
        'Enable instance usage limits.',
    'quotas.requestsPerMinutePerUser':
        'Per-user allowance for LLM requests in one minute.',
    'quotas.maxConversationsPerUser':
        'Configured conversation limit per user. Set null for unlimited.',
    'quotas.maxMessagesPerUserPerDay':
        'Configured daily message limit per user. Set null for unlimited.',
    'quotas.operationRateLimits':
        'Override rates for named server operations. Each entry can set windowMs, maxRequests, or both.',
    'ai.providers.openRouter.baseUrl':
        'Base URL for the OpenRouter API.',
    'ai.providers.openRouter.allowUserKeyOverride':
        'Allow a user to supply their own OpenRouter key when the instance has a key.',
    'ai.providers.openRouter.requireUserKey':
        'Require users to supply an OpenRouter key.',
    'ai.providers.openRouter.responseHeadersTimeoutMs':
        'Time in milliseconds to wait for upstream response headers.',
    'ai.providers.openRouter.streamIdleTimeoutMs':
        'Time in milliseconds a stream may be idle between upstream reads.',
    'ai.providers.openRouter.oauth.redirectUri':
        'Public callback URI for the OpenRouter authorization flow.',
    'ai.providers.openRouter.oauth.clientId':
        'Public client identifier for OpenRouter authorization.',
    'ai.providers.openRouter.oauth.authUrl':
        'URL used to start the OpenRouter authorization flow.',
    'ai.providers.openAi.baseUrl':
        'Server endpoint for direct OpenAI API requests.',
    'ai.toolSelectionTimeoutMs':
        'Time allowed in milliseconds for the tool selection model to choose tools.',
    'ai.defaultModels.chat':
        'Model ID used for chat when there is no saved selection or applicable workspace model.',
    'ai.defaultModels.document':
        'Fallback model ID for the document AI editor.',
    'ai.defaultModels.fast':
        'Model ID for short tasks such as title generation and editor autocomplete.',
    'ai.defaultModels.openRouterDecision':
        'OpenRouter model ID for decision requests routed through OpenRouter.',
    'backgroundJobs.enabled':
        'Enable background generation on a supported authenticated deployment. Configure its encryption key in the environment.',
    'backgroundJobs.maxConcurrentJobs':
        'Maximum concurrent background jobs across the instance.',
    'backgroundJobs.maxConcurrentJobsPerWorkspace':
        'Maximum concurrent background jobs for one workspace.',
    'backgroundJobs.maxConcurrentJobsPerUser':
        'Maximum concurrent background jobs for one user.',
    'backgroundJobs.jobTimeoutSeconds':
        'Maximum lifetime of a background job in seconds.',
    'backgroundJobs.admissionTimeoutMs':
        'Time in milliseconds to wait for confirmation that a background generation started.',
    'integrations.webhooks.maxPerUser':
        'Maximum webhooks a user can register.',
    'integrations.webhooks.adminMax':
        'Maximum admin webhooks.',
    'integrations.webhooks.rateLimitPerMinute':
        'Webhook delivery rate limit per minute.',
    'integrations.webhooks.deliveryTimeoutMs':
        'Time allowed in milliseconds for a webhook delivery request.',
    'integrations.webhooks.maxRetryHours':
        'Maximum time in hours to retry a failed webhook delivery.',
    'integrations.webhooks.logRetentionHours':
        'Time in hours to keep webhook delivery logs.',
    'integrations.webhooks.maxConcurrentDeliveries':
        'Maximum webhook deliveries the dispatcher runs concurrently.',
    'integrations.webhooks.messagePreviewMaxChars':
        'Maximum characters of message content included in a webhook preview.',
    'integrations.webhooks.enabled':
        'Enable webhooks for an authenticated deployment.',
    'integrations.connectors.maxPerWorkspace':
        'Maximum connectors registered in one workspace.',
    'integrations.connectors.maxToolsPerConnector':
        'Maximum actions one connector can advertise during discovery.',
    'integrations.connectors.maxUploadMiB':
        'Maximum size in MiB of a file sent through a connector upload action.',
    'integrations.connectors.discoveryTimeoutMs':
        'Time allowed in milliseconds to discover connector capabilities.',
    'integrations.connectors.actionTimeoutMs':
        'Time allowed in milliseconds for a connector action request.',
    'integrations.connectors.approvalWaitSeconds':
        'Time in seconds to wait for approval of a connector action.',
    'documents.history.recentRevisions':
        'Number of newest document revisions to prioritize during retention.',
    'documents.history.dailySnapshotDays':
        'Number of previous UTC days for which to retain one available document revision per day, subject to the revision budget.',
    'documents.history.budgetMiBPerDocument':
        'Space budget in MiB for one document\'s revisions. The newest complete revision is preserved.',
    'documents.ai.maxAttachments':
        'Maximum attachments included with a document AI prompt.',
    'documents.ai.maxQuickActions':
        'Maximum custom quick actions available in the document AI editor.',
    'documents.autocomplete.debounceMs':
        'Pause in milliseconds after typing before requesting a document completion.',
    'documents.autocomplete.timeoutMs':
        'Time in milliseconds to wait for an editor autocomplete response.',
    'projects.memory.maxEntriesPerProject':
        'Maximum memory entries stored for one project.',
    'projects.memory.manualContextKiB':
        'Total text budget in KiB for manually added memories selected for project context.',
    'projects.memory.automaticContextEntries':
        'Maximum automatically generated memories selected for project context.',
    'operations.diagnostics.chatReportMaxCount':
        'Maximum number of chat diagnostic reports kept by the instance.',
    'operations.diagnostics.chatReportRetentionDays':
        'Maximum age in days of a retained chat diagnostic report.',
    'operations.deadlines.startupHealthSeconds':
        'How long the managed CLI waits in seconds for the app\'s deep health check.',
    'operations.deadlines.updateSeconds':
        'Time in seconds allowed for the managed dashboard operator\'s update, recovery or preview subprocess.',
    'operations.deadlines.shutdownMs':
        'Time in milliseconds allowed for graceful server shutdown.',
    'operations.retention.deletedWorkspaceDays':
        'Retention period in days for soft-deleted workspaces.',
    'operations.pluginArchives.maxZipBytes':
        'Maximum compressed size in bytes for an uploaded plugin archive.',
    'operations.pluginArchives.maxFiles':
        'Maximum files accepted by the plugin archive installer.',
    'operations.pluginArchives.maxTotalBytes':
        'Maximum total unpacked size in bytes for a plugin archive.',
    'operations.pluginArchives.allowedExtensions':
        'Filename extensions accepted when installing a plugin archive.',
};
for (const [path, description] of Object.entries(descriptions)) {
    const schema = path.split('.').reduce((node, key) => node.properties[key], operatorSchema);
    schema.description = [description, schema.description].filter(Boolean).join(' ');
}
function validate(value, schema, path) {
    const fail = (reason) => {
        throw new Error('Invalid or3.config.json at ' + path + ': ' + reason);
    };
    if ('const' in schema) {
        if (value !== schema.const) fail('unsupported version');
        return;
    }
    if (Array.isArray(schema.type) && value === null) return;
    const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
    if (type === 'object') {
        if (!value || typeof value !== 'object' || Array.isArray(value)) fail('expected object');
        for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) fail('missing ' + key);
        for (const [key, child] of Object.entries(value)) {
            const next = Object.hasOwn(schema.properties ?? {}, key)
                ? schema.properties[key]
                : schema.additionalProperties;
            if (!next || ['__proto__', 'constructor', 'prototype'].includes(key))
                fail('unknown field ' + key);
            validate(child, next, path + '.' + key);
        }
    } else if (type === 'array') {
        if (!Array.isArray(value)) fail('expected array');
        for (const item of value) validate(item, schema.items, path);
    } else if (type === 'integer' || type === 'number') {
        if (
            !Number.isFinite(value) ||
            (type === 'integer' && !Number.isSafeInteger(value)) ||
            value < schema.minimum ||
            value <= schema.exclusiveMinimum ||
            value > schema.maximum ||
            (schema.multipleOf && !Number.isSafeInteger(value / schema.multipleOf))
        )
            fail('outside supported numeric range');
    } else if (schema.format === 'uri' && !URL.canParse(value)) {
        fail('expected an absolute HTTP URL');
    } else if (
        typeof value !== type ||
        (schema.pattern && !new RegExp(schema.pattern).test(value)) ||
        (schema.enum && !schema.enum.includes(value)) ||
        value.length < schema.minLength ||
        value.length > schema.maxLength
    )
        fail('expected ' + (schema.enum?.join(' or ') ?? type));
}

export function readOperatorConfig(directory, env = process.env) {
    const file = resolve(directory, env.OR3_CONFIG_FILE || 'or3.config.json');
    let input;
    try {
        input = readFileSync(file, 'utf8');
    } catch (error) {
        if (error.code === 'ENOENT' && !env.OR3_CONFIG_FILE) return {};
        throw error;
    }
    return parseOperatorConfig(input, file);
}

function parseOperatorConfig(input, file) {
    let data;
    try {
        data = JSON.parse(input);
    } catch {
        throw new Error('Invalid JSON in ' + file);
    }
    validate(data, operatorSchema, '$');
    return data;
}

export function resolveOperatorConfig(directory, env = process.env) {
    return resolveOperatorValues(readOperatorConfig(directory, env), env);
}

export function assertOperatorConfig(input, file, env) {
    const data = parseOperatorConfig(input, file);
    if (env !== undefined) resolveOperatorValues(data, env);
}

function resolveOperatorValues(data, env) {
    const environment = { ...env };
    const publicPolicy = {};
    const privatePolicy = {};
    for (const [path, field] of fields) {
        const value = path.split('.').reduce((obj, key) => obj?.[key], data);
        if (value === undefined && (!field.env || environment[field.env] === undefined)) continue;
        if (!field.env) {
            const privateField = path.startsWith('operations.') || path.startsWith('integrations.webhooks.');
            (privateField ? privatePolicy : publicPolicy)[path] = value;
            continue;
        }
        const encoded = environment[field.env] ?? field.encode(value);
        environment[field.env] = encoded;
        const projected =
            field.schema.type === 'array' && path !== 'operations.pluginArchives.allowedExtensions'
                ? JSON.stringify(
                      encoded
                          .split(',')
                          .map((s) => s.trim())
                          .filter(Boolean),
                  )
                : field.schema.type === 'string' && field.runtime.length
                  ? JSON.stringify(encoded)
                  : encoded;
        for (const key of field.runtime) environment['NUXT_' + key] ??= projected;
    }
    if (
        data.files?.storage?.capacityWarningPercent !== undefined ||
        data.files?.storage?.capacityCriticalPercent !== undefined
    ) {
        const warning = Number(environment.NUXT_PUBLIC_STORAGE_CAPACITY_WARNING_PERCENT ?? 85);
        const critical = Number(environment.NUXT_PUBLIC_STORAGE_CAPACITY_CRITICAL_PERCENT ?? 95);
        if (warning >= critical)
            throw new Error('Invalid files.storage thresholds: warning must be below critical');
    }
    if (data.backgroundJobs?.enabled && environment.OR3_BACKGROUND_STREAMING_ENABLED === 'true') {
        if (environment.SSR_AUTH_ENABLED !== 'true') {
            environment.OR3_BACKGROUND_STREAMING_ENABLED = 'false';
        } else if ((environment.OR3_BACKGROUND_ENCRYPTION_KEY?.trim().length ?? 0) < 32) {
            throw new Error('backgroundJobs.enabled requires OR3_BACKGROUND_ENCRYPTION_KEY (at least 32 characters)');
        }
    }
    return { environment, publicPolicy, privatePolicy };
}
