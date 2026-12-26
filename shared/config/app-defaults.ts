import type { ResolvedOr3Config } from '../../types/or3-config';
import {
    DEFAULT_SITE_NAME,
    DEFAULT_THEME,
    DEFAULT_MAX_FILE_SIZE_BYTES,
    DEFAULT_MAX_CLOUD_FILE_SIZE_BYTES,
    DEFAULT_MAX_FILES_PER_MESSAGE,
    DEFAULT_PANE_COUNT,
    DEFAULT_MAX_PANES,
} from './constants';

export function createDefaultOr3Config(): ResolvedOr3Config {
    return {
        site: {
            name: DEFAULT_SITE_NAME,
            description: '',
            logoUrl: '',
            faviconUrl: '',
            defaultTheme: DEFAULT_THEME,
            disabledThemes: [],
        },
        features: {
            workflows: {
                enabled: true,
                editor: true,
                slashCommands: true,
                execution: true,
            },
            documents: {
                enabled: true,
            },
            backup: {
                enabled: true,
            },
            mentions: {
                enabled: true,
                documents: true,
                conversations: true,
            },
            dashboard: {
                enabled: true,
            },
            workspaceTabs: {
                enabled: true,
            },
            shop: {
                enabled: false,
            },
        },
        limits: {
            maxFileSizeBytes: DEFAULT_MAX_FILE_SIZE_BYTES,
            maxCloudFileSizeBytes: DEFAULT_MAX_CLOUD_FILE_SIZE_BYTES,
            maxFilesPerMessage: DEFAULT_MAX_FILES_PER_MESSAGE,
            localStorageQuotaMB: null,
        },
        ui: {
            defaultPaneCount: DEFAULT_PANE_COUNT,
            maxPanes: DEFAULT_MAX_PANES,
            sidebarCollapsedByDefault: false,
        },
        extensions: {
            plugins: {
                modules: [],
                defaultEnabled: [],
            },
        },
        legal: {
            termsUrl: '',
            privacyUrl: '',
        },
    };
}
