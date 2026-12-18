import type { PortableUiView } from './ui';

export type PluginTrustMode = 'trusted-host' | 'isolated-client' | 'isolated-server';
export type PluginClientIsolation = 'host' | 'iframe' | 'worker';
export type PluginServerRouteMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export type PluginGrant =
    | 'ui.dashboard.register'
    | 'ui.sidebar.register'
    | 'ui.pane.register'
    | 'ui.card.register'
    | 'ui.action.register'
    | 'ui.command-palette.register'
    | 'ui.workspace-profile.register'
    | 'ai.provider'
    | 'tools.use'
    | 'jobs.background'
    | 'hooks.emit'
    | 'ui.toast'
    | 'ui.confirm'
    | 'ui.progress'
    | 'panes.open'
    | 'commands.register'
    | 'commands.run.public'
    | 'chat.create'
    | 'chat.read'
    | 'chat.message.write'
    | 'chat.message.renderer'
    | 'chat.tool.card'
    | 'chat.tool.card.embed'
    | 'chat.editor.extension'
    | 'workspace.read'
    | 'workspace.switch'
    | 'workspace.connections.read'
    | 'workspace.connections.manage'
    | 'events.register'
    | 'ai.models'
    | 'ai.complete'
    | 'ai.images.generate'
    | 'secrets.read'
    | 'secrets.write'
    | 'secrets.use'
    | 'files.import.local'
    | 'files.read.workspace'
    | 'files.export.local'
    | 'files.export.workspace'
    | 'files.pick'
    | 'files.read'
    | 'files.write'
    | 'files.catalog.read'
    | 'files.catalog.write'
    | 'files.actions.register'
    | 'network.stream'
    | 'activity.register'
    | 'documents.read'
    | 'documents.write'
    | 'media.microphone.record'
    | 'media.captures.metadata.read'
    | 'media.captures.play'
    | 'recordings.metadata.read'
    | 'tools.register.client'
    | 'tools.register.server'
    | 'tools.model.register'
    | 'posts.read'
    | 'posts.write'
    | 'hooks.register'
    | 'network.http'
    | 'storage.read'
    | 'storage.write'
    | 'settings.read'
    | 'settings.write';

export interface PluginDependencyV2 {
    readonly id: string;
    readonly range: string;
    readonly features?: readonly string[];
}

/** Host-bundled Lucide icon named by a V2 manifest, such as `lucide:braces`. */
export const PLUGIN_ICON_NAME_PATTERN = /^lucide:[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const PLUGIN_LIBRARY_CATEGORIES = [
    'research', 'writing', 'developer-tools', 'automation', 'data', 'design',
    'utilities', 'business', 'social', 'images', 'pdf', 'other',
] as const;

export type PluginLibraryCategory = (typeof PLUGIN_LIBRARY_CATEGORIES)[number];
export type PluginLibraryCategoryInput = PluginLibraryCategory | 'text' | 'developer';

export interface PluginChatHomeWidget {
    readonly id: string;
    readonly label: string;
    readonly icon: string;
    readonly preferredColumns: 1 | 2;
    readonly kind: 'view' | 'action';
    readonly preview: Pick<PortableUiView, 'title' | 'nodes'>;
    readonly settings?: readonly {
        readonly id: string;
        readonly label: string;
        readonly choices: readonly { readonly value: string; readonly label: string }[];
    }[];
}

export interface PluginManifestV2 {
    readonly chatHomeWidgets?: readonly PluginChatHomeWidget[];
    readonly toolCards?: readonly PluginToolCardManifestEntry[];
    readonly manifestVersion: 2;
    readonly kind: 'plugin';
    readonly id: string;
    readonly name: string;
    readonly version: string;
    readonly description?: string;
    /** Whether the plugin's core features work without a connection after OR3 and the plugin have loaded. */
    readonly worksOffline?: boolean;
    /** Package-relative path to a validated static PNG or WebP app icon. */
    readonly icon?: string;
    /** Host-bundled Lucide icon such as `lucide:braces`, drawn in the active theme's colors. */
    readonly iconName?: string;
    /**
     * Category for the installed-plugin library. Omitted means Other.
     * The host groups legacy `text` under Writing and `developer` under Developer Tools.
     */
    readonly libraryCategory?: PluginLibraryCategoryInput;
    /** Publisher-declared SPDX license identifier or expression. */
    readonly license?: string;
    readonly capabilities?: readonly string[];
    readonly engines: {
        readonly or3: string;
        readonly pluginApi: string;
    };
    readonly runtime: {
        readonly client?: {
            readonly entry: string;
            readonly format: 'esm';
            readonly isolation: PluginClientIsolation;
        };
        readonly server?: {
            readonly entry?: string;
            readonly routes?: readonly {
                readonly method: PluginServerRouteMethod;
                readonly path: string;
                readonly handler: string;
                readonly permission?: string;
            }[];
        };
    };
    readonly requestedGrants: readonly PluginGrant[];
    readonly features: {
        readonly required: readonly string[];
        readonly optional: readonly string[];
    };
    readonly dependencies: {
        readonly required: readonly PluginDependencyV2[];
        readonly optional: readonly PluginDependencyV2[];
    };
    readonly trust: PluginTrustMode;
    readonly settings: {
        readonly schema?: string;
        readonly version: number;
    };
    readonly stateCompatibility: {
        readonly version: number;
        readonly reads: {
            readonly minimum: number;
            readonly maximum: number;
        };
        readonly rollback: 'safe' | 'migration-required' | 'unsupported';
    };
    readonly integrity?: {
        readonly package: `sha256-${string}`;
    };
}

export interface PluginToolCardManifestEntry {
    readonly id: string;
    readonly tool: string;
    readonly entry: string;
    readonly label?: string;
    readonly placement?: 'inline' | 'end';
    readonly renderWhile?: 'complete' | 'always';
    readonly chrome?: 'card' | 'none';
    readonly minHeight?: number;
    readonly embeds?: {
        readonly frames?: readonly string[];
        readonly images?: readonly string[];
    };
}
