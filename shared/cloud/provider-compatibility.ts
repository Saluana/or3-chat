import type { WizardAnswers } from './wizard/types';
import { resolveEffectiveConnectProvider } from './wizard/connect-provider';

export type ProviderRole = 'auth' | 'sync' | 'storage';

export interface ProviderPackageContract {
    packageName: string;
    roles: readonly ProviderRole[];
    optional?: boolean;
    replayUploadCommit?: boolean;
    chatAttachments?: boolean;
    /** Session credentials rotated by the internal SSR session request. */
    ssrSessionCookie?: RegExp;
}

export interface SupportedProviderStack {
    id: string;
    auth: string | null;
    sync: string | null;
    storage: string | null;
}

export const LOCAL_PROVIDER_IDS = new Set([
    'custom',
    'memory',
    'redis',
    'postgres',
]);

export const SUPABASE_PACKAGE = 'or3-provider-supabase';
// Optional source installs are independent of the managed image's dependency list.
export const SUPABASE_VERSION = '0.1.0';

export const PROVIDER_PACKAGE_CONTRACTS: Readonly<
    Record<string, ProviderPackageContract>
> = {
    postgresql: {
        packageName: SUPABASE_PACKAGE,
        roles: ['sync'],
        optional: true,
    },
    supabase: {
        packageName: SUPABASE_PACKAGE,
        roles: ['auth', 'storage'],
        ssrSessionCookie: /^(?:__Host-)?or3_sb_[a-f0-9]{16}_[a-f0-9-]{36}_(?:access|refresh)=/i,
        optional: true,
        replayUploadCommit: true,
        chatAttachments: true,
    },
    'basic-auth': {
        packageName: 'or3-provider-basic-auth',
        roles: ['auth'],
    },
    clerk: {
        packageName: 'or3-provider-clerk',
        roles: ['auth'],
    },
    convex: {
        packageName: 'or3-provider-convex',
        replayUploadCommit: true,
        chatAttachments: true,
        roles: ['sync', 'storage'],
    },
    sqlite: {
        packageName: 'or3-provider-sqlite',
        roles: ['sync'],
    },
    fs: {
        packageName: 'or3-provider-fs',
        replayUploadCommit: true,
        chatAttachments: true,
        roles: ['storage'],
    },
    s3: {
        packageName: 'or3-provider-s3',
        replayUploadCommit: true,
        chatAttachments: true,
        roles: ['storage'],
    },
};

export const SUPPORTED_PROVIDER_STACKS: readonly SupportedProviderStack[] = [
    { id: 'local-only', auth: null, sync: null, storage: null },
    { id: 'legacy-cloud', auth: 'clerk', sync: 'convex', storage: 'convex' },
    { id: 'default-ssr', auth: 'basic-auth', sync: 'sqlite', storage: 'fs' },
    { id: 'basic-sqlite-s3', auth: 'basic-auth', sync: 'sqlite', storage: 's3' },
    { id: 'clerk-sqlite-s3', auth: 'clerk', sync: 'sqlite', storage: 's3' },
    { id: 'clerk-sqlite-fs', auth: 'clerk', sync: 'sqlite', storage: 'fs' },
    {
        id: 'basic-convex',
        auth: 'basic-auth',
        sync: 'convex',
        storage: 'convex',
    },
    {
        id: 'basic-convex-s3',
        auth: 'basic-auth',
        sync: 'convex',
        storage: 's3',
    },
];

export function providerPackageName(id: string): string {
    return PROVIDER_PACKAGE_CONTRACTS[id]?.packageName ?? `or3-provider-${id}`;
}

export function providerIdToModuleId(providerId: string): string | null {
    const id = providerId.trim();
    if (!id || LOCAL_PROVIDER_IDS.has(id)) return null;
    return `${providerPackageName(id)}/nuxt`;
}

interface ProviderSelection {
    role: ProviderRole;
    id: string;
    setting: string;
}

interface SelectionInput {
    auth?: string;
    sync: string;
    storage?: string;
    connect?: string;
    limits?: string;
    background?: string;
}

// The sync package supplies the workspace store even when replication is off.
// Connect, rate limits and jobs can use an independently selected backend.
function selectProviders(input: SelectionInput): ProviderSelection[] {
    if (!input.auth) return [];
    const selections: ProviderSelection[] = [];
    function add(role: ProviderRole, setting: string, id?: string) {
        if (id?.trim()) selections.push({ role, setting, id: id.trim() });
    }
    add('auth', 'auth.provider', input.auth);
    add('sync', 'auth workspace store (sync.provider)', input.sync);
    add('storage', 'storage.provider', input.storage);
    add('sync', 'connect.provider', input.connect);
    add('sync', 'limits.storageProvider', input.limits);
    add('sync', 'backgroundStreaming.storageProvider', input.background);
    return selections;
}

export function wizardProviderSelections(answers: WizardAnswers) {
    return selectProviders({
        auth: answers.ssrAuthEnabled ? answers.authProvider : undefined,
        sync: answers.syncProvider,
        storage: answers.storageEnabled ? answers.storageProvider : undefined,
        connect: answers.connectEnabled ? resolveEffectiveConnectProvider(answers) : undefined,
        limits: answers.limitsEnabled ? answers.limitsStorageProvider : undefined,
    });
}

export function modulesForSelections(selections: ProviderSelection[]) {
    const modules = new Map<string, string>();
    for (const { setting, id } of selections) {
        const moduleId = providerIdToModuleId(id);
        if (moduleId && !modules.has(moduleId)) modules.set(moduleId, setting);
    }
    return [...modules].map(([moduleId, setting]) => ({ moduleId, setting }));
}

/** Package-backed requirements. Custom registrations are verified at startup. */
export function requiredProviderModules(
    config: import('../../types/or3-cloud-config').Or3CloudConfig,
    env: Readonly<Record<string, string | undefined>>,
) {
    return modulesForSelections(selectProviders({
        auth: config.auth.enabled ? config.auth.provider : undefined,
        sync: config.sync.provider,
        storage: config.storage.enabled ? config.storage.provider : undefined,
        connect: env.OR3_CONNECT_ENABLED === 'true'
            ? env.OR3_CONNECT_PROVIDER?.trim() || config.sync.provider : undefined,
        limits: config.limits?.enabled ? config.limits.storageProvider : undefined,
        background: config.backgroundStreaming?.enabled
            ? config.backgroundStreaming.storageProvider : undefined,
    }));
}
