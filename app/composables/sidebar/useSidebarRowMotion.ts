import { computed, onScopeDispose, shallowRef, watch, type Ref } from 'vue';
import { subscribeActiveWorkspaceDb } from '~/db/client';
import { disclosureMotionDuration } from '~/utils/motion';

export function useSidebarRowMotion<Row extends { key: string }, Group extends string>(
    rows: Readonly<Ref<Row[]>>,
    scope: () => string | false,
    group: (row: Row) => Group | undefined,
    groupCollapsed: (group: Group) => boolean
) {
    const entering = shallowRef<ReadonlySet<string>>(new Set());
    const leaving = shallowRef<ReadonlySet<string>>(new Set());
    const retained = shallowRef<Array<{ row: Row; nextKey?: string }>>([]);
    let timer: ReturnType<typeof setTimeout> | undefined;

    function reset() {
        clearTimeout(timer);
        entering.value = new Set();
        leaving.value = new Set();
        retained.value = [];
    }

    const unsubscribe = subscribeActiveWorkspaceDb(reset);
    onScopeDispose(() => {
        clearTimeout(timer);
        unsubscribe();
    });

    watch([rows, scope], ([next, currentScope], [previous, previousScope]) => {
        if (!currentScope || currentScope !== previousScope) {
            reset();
            return;
        }
        const nextKeys = new Set(next.map(row => row.key));
        const previousGroups = new Map(previous.map(row => [row.key, group(row)]));
        const added = next.filter(row => {
            const id = group(row);
            return id !== undefined && (!previousGroups.has(row.key) || previousGroups.get(row.key) !== id);
        });
        const removed: Array<{ row: Row; nextKey?: string }> = [];
        let nextKey: string | undefined;
        for (let index = previous.length - 1; index >= 0; index--) {
            const row = previous[index]!;
            if (nextKeys.has(row.key)) {
                nextKey = row.key;
                continue;
            }
            const id = group(row);
            if (id !== undefined && !groupCollapsed(id)) removed.push({ row, nextKey });
        }
        removed.reverse();
        if (!added.length && !removed.length) return;
        const duration = disclosureMotionDuration();
        // A new query, page of history, or bulk refresh must stay responsive.
        if (!duration || added.length + removed.length > 8) {
            reset();
            return;
        }
        clearTimeout(timer);
        entering.value = new Set([...entering.value, ...added.map(row => row.key)]);
        retained.value = [...retained.value.filter(entry => !nextKeys.has(entry.row.key)), ...removed];
        leaving.value = new Set(retained.value.map(entry => entry.row.key));
        timer = setTimeout(reset, duration + 34);
    });

    // Keep targets still under the pointer during recency-only updates.
    // Additions, removals, filters and disclosure changes always win.
    const hovering = shallowRef(false);
    const visibleRows = computed<Row[]>((previous) => {
        if (!retained.value.length) {
            const next = rows.value;
            if (hovering.value && previous?.length === next.length) {
                const byKey = new Map(next.map(row => [row.key, row]));
                if (previous.every(row => byKey.has(row.key) && group(row) === group(byKey.get(row.key)!)))
                    return previous.map(row => byKey.get(row.key)!);
            }
            return next;
        }
        const result = rows.value.slice();
        for (const { row, nextKey } of retained.value) {
            const index = nextKey ? result.findIndex(candidate => candidate.key === nextKey) : -1;
            result.splice(index < 0 ? result.length : index, 0, row);
        }
        return result;
    });

    return { visibleRows, entering, leaving, hovering };
}
