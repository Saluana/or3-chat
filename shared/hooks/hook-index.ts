import type { DispatchEntry } from './hook-dispatch';
import type { HookFn } from './hook-engine-core';

export interface IndexedHook extends DispatchEntry {
    readonly name: string;
    readonly sequence: number;
    readonly matcher?: RegExp;
}

export function globToRegExp(glob: string): RegExp {
    const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${escaped}$`);
}

export function compareRecords(left: IndexedHook, right: IndexedHook): number {
    return left.priority - right.priority || left.sequence - right.sequence;
}

/** Storage order differs across engines. Lookup and removal use registration
 * order, while dispatch merges exact and wildcard matches in priority order. */
export class HookIndex<T extends IndexedHook> {
    readonly exact = new Map<string, T[]>();
    readonly wildcards: T[] = [];

    matching(name: string, visible?: (record: T) => boolean): T[] {
        const exact = this.exact.get(name) ?? [];
        const matches = visible ? exact.filter(visible) : exact.slice();
        for (const record of this.wildcards) {
            if (record.matcher!.test(name) && (!visible || visible(record))) {
                matches.push(record);
            }
        }
        return matches.sort(compareRecords);
    }

    has(name: string, fn?: HookFn, visible?: (record: T) => boolean): boolean | number {
        if (fn) {
            // Callback queries require the registered pattern itself.
            return this.firstRegistration(name, fn, visible)?.priority ?? false;
        }
        const exact = this.exact.get(name);
        return (
            Boolean(visible ? exact?.some(visible) : exact?.length) ||
            this.wildcards.some(
                (record) => record.matcher!.test(name) && (!visible || visible(record))
            )
        );
    }

    private firstRegistration(
        name: string,
        fn: HookFn,
        include?: (record: T) => boolean
    ): T | undefined {
        const records = name.includes('*') ? this.wildcards : this.exact.get(name);
        let first: T | undefined;
        for (const record of records ?? []) {
            if (
                record.name === name &&
                record.fn === fn &&
                (!include || include(record)) &&
                (!first || record.sequence < first.sequence)
            ) {
                first = record;
            }
        }
        return first;
    }

    /** Exact removal takes all matching entries. Wildcards take only the oldest. */
    forRemoval(name: string, fn: HookFn, priority?: number, legacy?: (record: T) => boolean): T[] {
        const include = (record: T) =>
            (priority === undefined || record.priority === priority) && (!legacy || legacy(record));
        if (name.includes('*')) {
            const first = this.firstRegistration(name, fn, include);
            return first ? [first] : [];
        }
        return this.exact.get(name)?.filter((record) => record.fn === fn && include(record)) ?? [];
    }
}
