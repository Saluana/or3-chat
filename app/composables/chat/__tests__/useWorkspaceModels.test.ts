import { effectScope } from 'vue';
import { expect, it, vi } from 'vitest';
import { emptyWorkspaceModels } from '~~/shared/ai/workspace-models';
import { useWorkspaceModels } from '../useWorkspaceModels';

vi.mock('#imports', () => ({ useRuntimeConfig: () => ({ public: { ssrAuthEnabled: true } }) }));
vi.mock('~/db/client', () => ({
    getWorkspaceGeneration: () => 1,
    subscribeActiveWorkspaceDb: () => () => {},
}));
vi.mock('~/composables/auth/useSessionContext', () => ({
    getCachedSessionPayload: () => ({ session: { authenticated: true, workspace: { id: 'target' } } }),
}));

it('keeps the template model selection when the initial picker request finishes last', async () => {
    const scope = effectScope();
    const original = emptyWorkspaceModels();
    const configured = { ...original, defaultModel: 'example/one' };
    let finish!: (value: typeof original) => void;
    const first = new Promise<typeof original>(resolve => { finish = resolve; });
    const fetch = vi.fn().mockReturnValueOnce(first).mockResolvedValueOnce(configured);
    vi.stubGlobal('$fetch', fetch);
    try {
        const models = scope.run(() => useWorkspaceModels())!;
        const loading = models.load();
        const refresh = models.load({ force: true });
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(fetch).toHaveBeenLastCalledWith('/api/workspaces/models', { query: { workspaceId: 'target' } });
        await refresh;
        finish(original);
        await loading;
        expect(models.policy.value).toEqual(configured);
    } finally {
        scope.stop();
        vi.unstubAllGlobals();
    }
});
