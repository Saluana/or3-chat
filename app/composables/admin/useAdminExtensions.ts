/**
 * Shared types and utilities for admin extension management.
 * Consolidates common patterns from plugins.vue and themes.vue.
 */

import { ref } from 'vue';
import { useConfirmDialog } from './useConfirmDialog';
import { errorContains } from '~/utils/admin/parse-error';

/**
 * Standard admin intent header for admin API calls.
 */
export const ADMIN_HEADERS = { 'x-or3-admin-intent': 'admin' } as const;

export type ExtensionKind = 'plugin' | 'theme' | 'admin_plugin';

function extensionKindLabel(kind: ExtensionKind): string {
    if (kind === 'admin_plugin') return 'Admin plugin';
    if (kind === 'plugin') return 'Plugin';
    return 'Theme';
}

export type ExtensionItem = {
    id: string;
    name: string;
    version: string;
    kind: ExtensionKind;
    description?: string;
};

export type ExtensionInstallOptions = {
    kind: ExtensionKind;
    file: File;
    force?: boolean;
    workspaceId?: string;
    onSuccess?: () => Promise<void>;
};

export type ExtensionInstallResult =
    | {
          readonly ok: true;
          readonly manifest: ExtensionItem;
          readonly restartRequired: true;
      }
    | {
          readonly ok: true;
          readonly kind: 'v2-candidate';
          readonly workspaceId: string;
          readonly status: 'candidate-stored';
          readonly packageDigest: string;
          readonly grantReviewRequired?: boolean;
          readonly restartRequired: false;
      };

type V2CandidateBlockedInstallResult = {
    readonly ok: false;
    readonly kind: 'v2-candidate';
    readonly status: 'blocked';
    readonly stage: string;
    readonly codes: readonly string[];
};

function acceptedInstallResult(
    result: ExtensionInstallResult | V2CandidateBlockedInstallResult
): ExtensionInstallResult {
    if (result.ok) return result;
    if (result.codes.includes('module-loader-disabled')) {
        throw Object.assign(new Error('Package plugin loading is disabled'), {
            code: 'ERR_PLUGIN_LOADER_DISABLED',
        });
    }
    throw new Error(result.codes.join(', ') || `V2 candidate blocked during ${result.stage}`);
}

/**
 * Install an extension (plugin or theme) from a .zip file.
 * Handles duplicate detection and retry with force flag.
 */
export async function installExtension(options: ExtensionInstallOptions): Promise<ExtensionInstallResult | false> {
    const { file, force = false, onSuccess } = options;
    const formData = new FormData();
    formData.append('file', file);
    formData.append('expectedKind', options.kind);
    if (force) {
        formData.append('force', 'true');
    }
    if (options.workspaceId) {
        formData.append('workspaceId', options.workspaceId);
    }

    try {
        const result = acceptedInstallResult(await $fetch<
            ExtensionInstallResult | V2CandidateBlockedInstallResult,
            '/api/admin/extensions/install'
        >('/api/admin/extensions/install', {
            method: 'POST',
            body: formData,
            headers: ADMIN_HEADERS,
        }));
        if (onSuccess) await onSuccess();
        return result;
    } catch (error: unknown) {
        
        if (errorContains(error, 'already installed')) {
            const { confirm } = useConfirmDialog();
            const label = extensionKindLabel(options.kind);
            const confirmed = await confirm({
                title: `${label} Already Installed`,
                message: `This ${label.toLowerCase()} is already installed. Do you want to replace it with the new version?`,
                danger: true,
                confirmText: 'Replace',
            });
            if (!confirmed) return false;
            // Retry with force flag
            return await installExtension({ ...options, force: true });
        } else {
            throw error;
        }
    }
}

export type ExtensionUrlInstallOptions = {
    kind: ExtensionKind;
    url: string;
    force?: boolean;
    workspaceId?: string;
    onSuccess?: () => Promise<void>;
};

/**
 * Install an extension (plugin or theme) from a remote URL.
 * The server fetches the ZIP and runs the same install pipeline.
 */
export async function installExtensionFromUrl(
    options: ExtensionUrlInstallOptions
): Promise<ExtensionInstallResult | false> {
    const { url, force = false, onSuccess } = options;

    try {
        const result = acceptedInstallResult(await $fetch<
            ExtensionInstallResult | V2CandidateBlockedInstallResult,
            '/api/admin/extensions/install'
        >('/api/admin/extensions/install', {
            method: 'POST',
            body: {
                url,
                force,
                expectedKind: options.kind,
                ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
            },
            headers: ADMIN_HEADERS,
        }));
        if (onSuccess) await onSuccess();
        return result;
    } catch (error: unknown) {
        if (errorContains(error, 'already installed')) {
            const { confirm } = useConfirmDialog();
            const label = extensionKindLabel(options.kind);
            const confirmed = await confirm({
                title: `${label} Already Installed`,
                message: `This ${label.toLowerCase()} is already installed. Do you want to replace it with the new version?`,
                danger: true,
                confirmText: 'Replace',
            });
            if (!confirmed) return false;
            return await installExtensionFromUrl({ ...options, force: true });
        } else {
            throw error;
        }
    }
}

/**
 * Uninstall an extension by ID and kind.
 */
export async function uninstallExtension(
    id: string,
    kind: ExtensionKind,
    onSuccess?: () => Promise<void>
): Promise<void> {
    const { confirm } = useConfirmDialog();
    const label = extensionKindLabel(kind);
    const confirmed = await confirm({
        title: `Uninstall ${label}`,
        message: `Uninstall "${id}" from the site? It will no longer be available to users.`,
        danger: true,
        confirmText: 'Uninstall',
    });
    if (!confirmed) return;

    await $fetch<void, '/api/admin/extensions/uninstall'>('/api/admin/extensions/uninstall', {
        method: 'POST',
        body: { id, kind },
        headers: ADMIN_HEADERS,
    });

    if (onSuccess) await onSuccess();
}

/**
 * Composable for file input handling.
 * Returns ref to input element and trigger function.
 */
export function useFileInput() {
    const fileInput = ref<HTMLInputElement | null>(null);

    const triggerFileInput = () => {
        fileInput.value?.click();
    };

    return {
        fileInput,
        triggerFileInput,
    };
}
