import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { kv } from '~/db';
import { getDb, setActiveWorkspaceDb } from '~/db/client';
import { setHookEngine } from '~/core/hooks/useHooks';
import { createHookEngine } from '~/core/hooks/hooks';
import { createTypedHookEngine } from '~/core/hooks/typed-hooks';
import { useModelStore } from '~/composables/chat/useModelStore';
import type { OpenRouterModel } from '~/core/auth/models-service';
const m = (id: string, x = {}) => ({ id, name: id, ...x }) as OpenRouterModel;
const saved = async () =>
    (
        JSON.parse(
            (await kv.get('favorite_models', getDb()))?.value ?? '[]'
        ) as {
            id: string;
        }[]
    ).map((v) => v.id);
beforeEach(async () => {
    setHookEngine(createTypedHookEngine(createHookEngine()));
    await setActiveWorkspaceDb(
        'favorite-test-' + Math.random().toString(36).slice(2)
    ).open();
});
afterEach(async () => {
    vi.restoreAllMocks();
    const db = getDb();
    setActiveWorkspaceDb(null);
    await db.delete();
});
const ten = Array.from({ length: 10 }, (_, i) => m('vendor/m' + i));
it('retries a failed read before adding a favourite', async () => {
    await kv.set('favorite_models', JSON.stringify(ten), getDb());
    const store = useModelStore();
    store.favoriteModels.value = [];
    vi.spyOn(kv, 'get').mockRejectedValueOnce(
        new Error('transient IndexedDB failure')
    );
    await store.getFavoriteModels();

    await store.addFavoriteModel(m('vendor/new'));
    expect(await saved()).toEqual([...ten.map((v) => v.id), 'vendor/new']);
});
it('keeps valid favourites when another row is malformed', async () => {
    await kv.set(
        'favorite_models',
        JSON.stringify([
            ...ten,
            {
                id: 'vendor/odd',
                name: 'odd',
                reasoning: { supported_efforts: ['ultra'] },
            },
        ]),
        getDb()
    );
    const store = useModelStore();
    store.favoriteModels.value = [];
    await store.getFavoriteModels();

    expect(store.favoriteModels.value).toHaveLength(10);
    await store.addFavoriteModel(m('vendor/new'));
    expect(await saved()).toEqual([...ten.map((v) => v.id), 'vendor/new']);
});
it('serializes an addition with a pending load', async () => {
    await kv.set('favorite_models', JSON.stringify(ten), getDb());
    const store = useModelStore();
    store.favoriteModels.value = [];
    const loading = store.getFavoriteModels();
    await store.addFavoriteModel(m('vendor/new'));
    await loading;
    expect(await saved()).toEqual([...ten.map((v) => v.id), 'vendor/new']);
});
it('appends to existing favourites after loading', async () => {
    await kv.set('favorite_models', JSON.stringify(ten), getDb());
    const store = useModelStore();
    await store.getFavoriteModels();
    await store.addFavoriteModel(m('vendor/new'));
    expect(await saved()).toEqual([...ten.map((v) => v.id), 'vendor/new']);
});
