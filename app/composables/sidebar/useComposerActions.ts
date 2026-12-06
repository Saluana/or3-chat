import { computed, reactive } from 'vue';
import type { ComputedRef } from 'vue';
import type { Editor } from '@tiptap/vue-3';
import {
    createRegistrationHandle,
    type RegistrationHandle,
} from '~~/shared/plugins/registration-handle';
import { resolveChromeActions, type ChromeAction } from '~/utils/plugins/chrome-actions';
import { getContributionSurfaceSelection } from '~/composables/plugins/contribution-surface-selection';
import { getContributionSurfaceKernel } from '~/composables/plugins/contribution-surface-kernel';

export interface ComposerActionContext {
    /** The TipTap editor instance, if available */
    editor?: Editor | null;
    /** ID of the current thread, if any */
    threadId?: string | null;
    /** ID of the current pane, if any */
    paneId?: string | null;
    /** Whether AI content is currently streaming */
    isStreaming?: boolean;
    /** Host compaction controller belonging to this composer and pane. */
    compactThread?: () => Promise<void>;
    compactionBlockedReason?: string;
    /** Additional context properties for extensibility */
    [key: string]: unknown;
}

export interface ComposerAction extends ChromeAction<ComposerActionContext> {}

export interface ComposerActionEntry {
    /** The composer action definition */
    action: ComposerAction;
    /** Whether the action is currently disabled based on context */
    disabled: boolean;
}

const DEFAULT_ORDER = 200;

type OwnedComposerAction = {
    action: ComposerAction;
    owner: symbol;
};

interface ComposerActionsGlobalThis {
    __or3ComposerActionsRegistry?: Map<string, ComposerAction>;
    __or3ComposerActionsOwnedRegistry?: Map<string, OwnedComposerAction>;
}
const g = globalThis as typeof globalThis & ComposerActionsGlobalThis;
const ownedRegistry: Map<string, OwnedComposerAction> =
    g.__or3ComposerActionsOwnedRegistry ??
    (g.__or3ComposerActionsOwnedRegistry = new Map<string, OwnedComposerAction>());
const registry: Map<string, ComposerAction> =
    g.__or3ComposerActionsRegistry ??
    (g.__or3ComposerActionsRegistry = new Map<string, ComposerAction>());
const v2Kernel = getContributionSurfaceKernel<ComposerAction>('composer-actions', {
    getId: (action) => action.id,
    normalize: (action) => Object.freeze({ ...action }),
    // Composer's frozen V1 exception is an order-only stable sort.
    compare: (left, right) =>
        (left.order ?? DEFAULT_ORDER) - (right.order ?? DEFAULT_ORDER),
});

function useV2Surface(): boolean {
    return getContributionSurfaceSelection().isSelected('composer-actions');
}

const reactiveList = reactive<{ items: ComposerAction[] }>({ items: [] });

function sync() {
    reactiveList.items = Array.from(registry.values());
}

export function registerComposerAction(action: ComposerAction): RegistrationHandle {
    if (useV2Surface()) return v2Kernel.registry.registerLegacy({ value: action });
    if (import.meta.dev && registry.has(action.id)) {
        console.warn(
            `[useComposerActions] Overwriting existing action: ${action.id}`
        );
    }
    const owner = Symbol(`composer:${action.id}`);
    const frozen = Object.freeze({ ...action }) as ComposerAction;
    ownedRegistry.set(action.id, { action: frozen, owner });
    registry.set(action.id, frozen);
    sync();
    return createRegistrationHandle({
        id: action.id,
        owner,
        isCurrent: () => ownedRegistry.get(action.id)?.owner === owner,
        remove: () => {
            if (ownedRegistry.get(action.id)?.owner !== owner) return;
            ownedRegistry.delete(action.id);
            registry.delete(action.id);
            sync();
        },
    });
}

export function unregisterComposerAction(id: string) {
    if (useV2Surface()) {
        v2Kernel.registry.unregisterLegacy(id);
        return;
    }
    ownedRegistry.delete(id);
    if (registry.delete(id)) sync();
}

export function useComposerActions(
    context: () => ComposerActionContext = () => ({})
): ComputedRef<ComposerActionEntry[]> {
    return computed(() => {
        const ctx = context();
        const items = useV2Surface() ? v2Kernel.items.value : reactiveList.items;
        return resolveChromeActions(items, ctx);
    });
}

export function listRegisteredComposerActionIds(): string[] {
    return useV2Surface() ? [...v2Kernel.registry.listLegacyIds()] : Array.from(registry.keys());
}
