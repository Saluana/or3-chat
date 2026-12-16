import { shallowReactive } from 'vue';
import type { ShopItem, ShopPluginDetails } from '~~/shared/shop/view';

export function sameListing(a: ShopItem, b: ShopItem): boolean {
    return a.pluginId === b.pluginId && a.listedAt === b.listedAt &&
        a.listed === b.listed && a.kind === b.kind &&
        (a.kind !== 'plugin' || (b.kind === 'plugin' &&
            a.version === b.version && a.offerRevision === b.offerRevision));
}

/** Pane-local media requests. The selection's terms and rights always come
 * from its own fresh details response. Standalone listing requests stay separate. */
export function shopDetailsCache(read: (id: string, signal: AbortSignal) => Promise<ShopPluginDetails>) {
    const ready = shallowReactive(new Map<string, ShopPluginDetails>());
    const until = new Map<string, number>();
    const pending = new Map<string, { controller: AbortController; result: Promise<ShopPluginDetails> }>();

    function forget(id: string) {
        pending.get(id)?.controller.abort();
        pending.delete(id);
        ready.delete(id);
        until.delete(id);
    }
    function remember(answer: ShopPluginDetails) {
        const id = answer.plugin.pluginId;
        const previous = ready.get(id);
        if (previous && !sameListing(previous.plugin, answer.plugin)) forget(id);
        if (answer.plugin.kind !== 'plugin' || !answer.detailsAvailable || answer.mediaPending) return;
        ready.delete(id);
        ready.set(id, answer);
        until.set(id, Date.now() + 60_000);
        while (ready.size > 24) forget(ready.keys().next().value!);
    }
    function get(id: string) {
        if (ready.has(id) && (until.get(id) ?? 0) <= Date.now()) forget(id);
        return ready.get(id);
    }
    async function media(id: string, expected?: ShopItem) {
        const cached = get(id);
        if (cached && (!expected || sameListing(cached.plugin, expected))) return cached;
        if (cached) forget(id);
        let request = pending.get(id);
        if (!request) {
            if (pending.size >= 8) forget(pending.keys().next().value!);
            const controller = new AbortController();
            const result = read(id, controller.signal).then(answer => {
                controller.signal.throwIfAborted();
                if (answer.plugin.pluginId !== id) throw new Error('Unexpected Shop listing');
                return answer;
            }).finally(() => {
                if (pending.get(id)?.controller === controller) pending.delete(id);
            });
            request = { controller, result };
            pending.set(id, request);
        }
        const answer = await request.result;
        request.controller.signal.throwIfAborted();
        if (expected && !sameListing(expected, answer.plugin)) {
            if (ready.get(id) === answer) forget(id);
            throw new Error('Shop listing changed');
        }
        remember(answer);
        return answer;
    }
    function clear() {
        for (const entry of pending.values()) entry.controller.abort();
        pending.clear();
        ready.clear();
        until.clear();
    }
    return { ready, get, remember, forget, media, clear };
}
