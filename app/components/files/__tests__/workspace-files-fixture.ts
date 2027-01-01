import { vi } from 'vitest';
import { ref } from 'vue';

type Observer = {
    query(): Promise<unknown>;
    next(value: unknown): void;
    error(error: Error): void;
    unsubscribe(): void;
};
export const observers: Observer[] = [];
export const explorer = ref(false);
export const writable = ref(false);
export const backfill = vi.fn();
export const lookup = vi.fn();
export const onWorkspaceChange = vi.fn();
export const read = vi.fn();
export const row = (id: string) => ({
    id, title: id, postType: 'doc', content: 'Contents of ' + id, updated_at: 1, file_hashes: '[]',
});

vi.mock('dexie', async importOriginal => ({
    ...await importOriginal<typeof import('dexie')>(),
    liveQuery: (query: Observer['query']) => ({
        subscribe(observer: Observer) {
            const subscription = { ...observer, query, unsubscribe: vi.fn() };
            observers.push(subscription);
            return subscription;
        },
    }),
}));
vi.mock('~/utils/chat/workspace-items', () => ({
    readWorkspaceItem: (...args: unknown[]) => read(...args),
}));
vi.mock('~/db/files', () => ({ getFileBlob: vi.fn() }));
vi.mock('~/utils/files/image-previews', () => ({ imagePreview: async () => new Blob() }));
vi.mock('~/db/client', () => ({
    getActiveWorkspaceId: () => 'workspace',
    subscribeActiveWorkspaceDb: (callback: () => void) => { onWorkspaceChange.mockImplementation(callback); return vi.fn(); },
}));
vi.mock('~/db/explorer-items', () => ({}));
vi.mock('~/db/explorer-admission', () => ({}));
vi.mock('~/utils/errors', () => ({ reportError: (_: unknown, options: { message: string }) => options }));
vi.mock('~/composables/useIcon', () => ({ useIcon: () => ref('icon') }));
vi.mock('~/composables/auth/offline-workspace', () => ({ useOfflineWorkspace: () => ref(null) }));
vi.mock('~/composables/files/useWorkspaceFileActions', () => ({ useWorkspaceFileActions: () => ref([]) }));
vi.mock('~/composables/explorer/explorer-availability', () => ({ useExplorerAvailable: () => explorer }));
vi.mock('~/composables/explorer/useExplorerReveal', () => ({
    useFilesExplorerReveal: () => ref(null), useProjectExplorerReveal: () => ref(null),
}));
vi.mock('~/composables/explorer/useExplorerUndo', () => ({ useExplorerUndo: () => ({ clear: vi.fn() }) }));
vi.mock('~/composables/sidebar/useProjectSidebar', () => ({ useProjectSidebar: () => ({}) }));
vi.mock('~/components/search/PaletteImageThumb.vue', () => ({ default: {} }));
vi.mock('~/components/ui/AppModal.vue', () => ({ default: { template: '<div />' } }));

export function resetFilesPane() {
    observers.length = 0;
    explorer.value = false;
    writable.value = false;
    backfill.mockReset();
    onWorkspaceChange.mockReset();
    lookup.mockReset().mockImplementation(async (id: string) => row(id));
    read.mockReset().mockImplementation(async (_: unknown, { id }: { id: string }) => ({ row: row(id) }));
}

export function filesPaneStubs() {
    return {
        WorkspaceFilePreview: { props: ['title', 'imageUrl'], template: '<p>{{ title }} {{ imageUrl }}</p>' },
        UButton: { props: ['label'], template: '<button>{{ label }}</button>' },
        UAlert: { props: ['description'], template: '<p role="alert">{{ description }}</p>' },
        UIcon: true, UInput: true, USelectMenu: true, USelect: true, UDropdownMenu: true,
        UCheckbox: true, UProgress: true, UTree: true, UTooltip: true, UBadge: true,
    };
}
