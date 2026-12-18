import Dexie, { type Table } from 'dexie';
import { z } from 'zod';
import { widgetKey } from '~~/shared/workspace-chat-home/generated';
import { privateCacheEpoch } from '~/utils/private-cache-reset';

// Deliberately outside the workspace sync outbox, like private home drafts.
const value = z.union([z.boolean(), z.number(), z.string().max(1024)]);
const memory = z.record(widgetKey, value)
    .refine(entries => Object.keys(entries).length <= 50 && new TextEncoder().encode(JSON.stringify(entries)).length <= 65536);
export type WidgetMemory = z.infer<typeof memory>;
export const widgetChange = z.strictObject({ key: widgetKey, value });
let table: Table<WidgetMemory, string> | undefined;
function store() {
    if (!table) {
        const db = new Dexie('or3-home-widget-memory');
        db.version(1).stores({ memory: '' });
        table = db.table('memory');
    }
    return table;
}

// Only admitted designs with controls request progress. Collect their scopes
// until the current render finishes, then issue one read for the whole batch.
const pending = new Map<string, Promise<WidgetMemory | undefined>>();
let batch: { epoch: number; scopes: string[]; rows: Promise<(WidgetMemory | undefined)[]> } | undefined;
export function prefetchWidgetMemories(scopes: string[]) {
    const epoch = privateCacheEpoch();
    for (const scope of scopes) {
        const key = epoch + ':' + scope;
        if (pending.has(key)) continue;
        if (!batch || batch.epoch !== epoch) {
            const keys: string[] = [];
            const rows = Promise.resolve().then(() => {
                if (batch?.scopes === keys) batch = undefined;
                return store().bulkGet(keys);
            });
            batch = { epoch, scopes: keys, rows };
        }
        const index = batch.scopes.push(scope) - 1;
        const initial = batch.rows.then(rows => memory.parse(rows[index] ?? {}))
            .catch(() => undefined)
            .finally(() => pending.delete(key));
        pending.set(key, initial);
    }
}

export async function initialWidgetMemory(scope: string) {
    prefetchWidgetMemories([scope]);
    const initial = pending.get(privateCacheEpoch() + ':' + scope);
    return (initial && await initial) ?? readMemory(scope);
}
// Archive controls removed by a redesign separately. Reusing a control key
// restores its value, without counting stale controls against the live limit.
function prefix(scope: string) { return scope + ':control:'; }
export const controlKeys = z.array(widgetKey).max(50);
async function selectedMemory(scope: string, current: WidgetMemory, keys: string[]) {
    const missing = keys.filter(key => !Object.hasOwn(current, key));
    const saved = missing.length ? await store().bulkGet(missing.map(key => prefix(scope) + key)) : [];
    const selected = Object.fromEntries(Object.entries(current).filter(([key]) => keys.includes(key)));
    missing.forEach((key, i) => {
        const item = saved[i]?.[key];
        if (item !== undefined) selected[key] = item;
    });
    return memory.parse(selected);
}
export async function readMemory(scope: string, keys?: string[]): Promise<WidgetMemory> {
    const records = store();
    if (!keys) return memory.parse(await records.get(scope) ?? {});
    return records.db.transaction('r', records, async () =>
        selectedMemory(scope, await readMemory(scope), controlKeys.parse(keys)));
}
export function updateMemory(scope: string, change: z.infer<typeof widgetChange> | null, keys?: string[]) {
    const records = store();
    return records.db.transaction('rw', records, async () => {
        if (!change) {
            await records.delete(scope);
            await records.where(':id').startsWith(prefix(scope)).delete();
            return {};
        }
        let current = await readMemory(scope);
        if (keys) {
            controlKeys.parse(keys);
            if (!keys.includes(change.key)) throw Error('Unknown control');
            const retired = Object.entries(current).filter(([key]) => !keys.includes(key));
            if (retired.length) await records.bulkPut(
                retired.map(([key, item]) => ({ [key]: item })),
                retired.map(([key]) => prefix(scope) + key),
            );
            current = await selectedMemory(scope, current, keys);
        }
        const next = memory.parse({ ...current, [change.key]: change.value });
        await records.put(next, scope);
        if (keys) await records.bulkDelete(keys.map(key => prefix(scope) + key));
        return next;
    });
}
