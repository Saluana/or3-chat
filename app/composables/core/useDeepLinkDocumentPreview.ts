import { $fetch } from 'ofetch';
import { computed, shallowRef, watch } from 'vue';
import { documentPreviewSchema, type DocumentPreview } from '~~/shared/sync/document-preview';

export type DeepLinkDocumentPreviewScope = {
    workspaceId: string;
    principalId: string;
    documentId: string;
    authorizationRevision?: number;
    role: string;
    path: string;
};

/** One optional request for a waiting document; nothing is saved to Dexie. */
export function useDeepLinkDocumentPreview(scope: () => DeepLinkDocumentPreviewScope | null) {
    const preview = shallowRef<DocumentPreview | null>(null);
    const requestKey = computed(() => {
        const current = scope();
        return current && JSON.stringify([current.workspaceId, current.principalId, current.documentId,
            current.authorizationRevision, current.role, current.path]);
    });
    watch(requestKey, async (key, _, onCleanup) => {
        preview.value = null;
        const current = scope();
        if (!key || !current) return;
        const controller = new AbortController();
        onCleanup(() => controller.abort());
        try {
            const result = await $fetch<unknown>('/api/sync/document-preview', {
                query: { workspace_id: current.workspaceId, document_id: current.documentId },
                headers: { 'x-or3-account-id': current.principalId },
                credentials: 'same-origin',
                cache: 'no-store',
                retry: 0,
                timeout: 3_000,
                signal: controller.signal,
            });
            if (controller.signal.aborted || requestKey.value !== key) return;
            const parsed = documentPreviewSchema.safeParse(result);
            if (parsed.success && parsed.data.workspaceId === current.workspaceId &&
                parsed.data.documentId === current.documentId) preview.value = parsed.data;
        } catch {
            // Keep the existing wait UI on denied, unavailable or slow providers.
        }
    }, { immediate: true, flush: 'sync' });
    return preview;
}
