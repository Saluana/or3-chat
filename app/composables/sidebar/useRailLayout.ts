/**
 * Side rail arrangement: which plugin pages are pinned and the order of every
 * reorderable rail item, saved per user and workspace in browser storage.
 *
 * Rail keys are `page:<sidebar page id>`, `builtin:<name>` and
 * `footer:<name>`. `RAIL_SPACER` separates the top group from the group that
 * stays anchored to the bottom of the rail; moving an item across it moves the
 * item between the groups.
 *
 * Saved keys that are not currently available (a plugin still loading,
 * disabled or removed) are kept in place, so the rail keeps its arrangement
 * when they come back. New items take their default position next to their
 * default neighbour without moving anything the user arranged.
 */
import { computed, reactive, shallowRef } from 'vue';
import { useSessionContext } from '~/composables/auth/useSessionContext';

export const RAIL_SPACER = 'rail:spacer';
/** Sidebar page that lists installed plugins. */
export const LIBRARY_PANE_ID = 'or3-plugin-library';
export const LIBRARY_PAGE_ID = 'sidebar-plugin-library';
/** The arrangement the desktop rail currently shows; empty while no rail is mounted. */
export const railVisibleKeys = shallowRef<string[]>([]);
export const railPageKey = (pageId: string) => `page:${pageId}`;

const STORAGE_PREFIX = 'or3:rail-layout:v1';

interface SavedRailLayout {
    /** Pinned plugin sidebar page ids, in pin order. */
    pins: string[];
    /** Full rail order, including keys that are not currently available. */
    order: string[];
}

const layouts = reactive(new Map<string, SavedRailLayout>());

function isStringArray(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function read(key: string): SavedRailLayout {
    try {
        const parsed: unknown = JSON.parse(window.localStorage.getItem(key) ?? 'null');
        if (parsed && typeof parsed === 'object') {
            const { pins, order } = parsed as Record<string, unknown>;
            if (isStringArray(pins) && isStringArray(order)) {
                return { pins: [...new Set(pins)], order: [...new Set(order)] };
            }
        }
    } catch {
        // Blocked or corrupt storage: use the default arrangement.
    }
    return { pins: [], order: [] };
}

function write(key: string, layout: SavedRailLayout): void {
    try {
        window.localStorage.setItem(key, JSON.stringify(layout));
    } catch {
        // The arrangement still applies for this session.
    }
}

/** Places `visible` in order within `full`, keeping hidden keys next to their previous neighbour. */
export function mergeRailOrder(full: readonly string[], visible: readonly string[]): string[] {
    const shown = new Set(visible);
    const after = new Map<string | null, string[]>();
    let anchor: string | null = null;
    for (const key of full) {
        if (shown.has(key)) anchor = key;
        else after.set(anchor, [...(after.get(anchor) ?? []), key]);
    }
    return [...(after.get(null) ?? []), ...visible.flatMap((key) => [key, ...(after.get(key) ?? [])])];
}

/** The visible arrangement of `defaults` (available keys in default order) under a saved order. */
export function arrangeRail(saved: readonly string[], defaults: readonly string[]): string[] {
    if (!saved.includes(RAIL_SPACER)) return [...defaults];
    const available = new Set(defaults);
    const result = saved.filter((key) => available.has(key));
    defaults.forEach((key, index) => {
        if (result.includes(key)) return;
        let position = 0;
        for (let previous = index - 1; previous >= 0; previous--) {
            const at = result.indexOf(defaults[previous]!);
            if (at >= 0) {
                position = at + 1;
                break;
            }
        }
        result.splice(position, 0, key);
    });
    return result;
}

export function useRailLayout() {
    const session = useSessionContext({ autoLoad: false });
    const storageKey = computed(() => {
        const payload = session.data.value?.session;
        const user = payload?.user?.id || 'local';
        const workspace = payload?.workspace?.id || 'local';
        return `${STORAGE_PREFIX}:${encodeURIComponent(user)}:${encodeURIComponent(workspace)}`;
    });
    const layout = computed<SavedRailLayout>(() => {
        const key = storageKey.value;
        if (!layouts.has(key)) {
            layouts.set(key, import.meta.client ? read(key) : { pins: [], order: [] });
        }
        return layouts.get(key)!;
    });

    function save(next: SavedRailLayout): void {
        layouts.set(storageKey.value, next);
        write(storageKey.value, next);
    }

    const pins = computed(() => layout.value.pins);

    /** Applies the saved order to the available keys. */
    function arrange(defaults: readonly string[]): string[] {
        return arrangeRail(layout.value.order, defaults);
    }

    /** Saves a new visible arrangement (which must include `RAIL_SPACER`). */
    function setOrder(visible: readonly string[]): void {
        save({ ...layout.value, order: mergeRailOrder(layout.value.order, visible) });
    }

    /**
     * Pins a plugin page at `index` of the visible arrangement, or moves it
     * there when it is already pinned. Without an index a new pin goes after
     * the last pin, or after `fallbackAnchor`.
     */
    function pin(
        pageId: string,
        visible: readonly string[] = railVisibleKeys.value.length
            ? railVisibleKeys.value : [railPageKey(LIBRARY_PAGE_ID), RAIL_SPACER],
        index?: number,
        fallbackAnchor = railPageKey(LIBRARY_PAGE_ID)
    ): void {
        const key = railPageKey(pageId);
        const others = visible.filter((item) => item !== key);
        let at = index;
        if (at === undefined) {
            const current = visible.indexOf(key);
            if (current >= 0) at = current;
            else {
                const lastPin = others.reduce((last, item, position) =>
                    item.startsWith('page:') && layout.value.pins.includes(item.slice(5)) ? position : last, -1);
                const anchor = lastPin >= 0 ? lastPin : others.indexOf(fallbackAnchor);
                at = anchor >= 0 ? anchor + 1 : others.indexOf(RAIL_SPACER);
            }
        }
        const next = [...others];
        next.splice(Math.max(0, Math.min(at, next.length)), 0, key);
        const pinsNext = layout.value.pins.includes(pageId) ? layout.value.pins : [...layout.value.pins, pageId];
        save({ pins: pinsNext, order: mergeRailOrder(layout.value.order.filter((item) => item !== key), next) });
    }

    function unpin(pageId: string): void {
        const key = railPageKey(pageId);
        save({
            pins: layout.value.pins.filter((id) => id !== pageId),
            order: layout.value.order.filter((item) => item !== key),
        });
    }

    return { pins, arrange, setOrder, pin, unpin };
}
