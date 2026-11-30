import { expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { useConnectors } from '~/composables/connectors/useConnectors';
import { getActiveWorkspaceId, setActiveWorkspaceDb } from '~/db/client';
import { startCloudConnectors } from '../cloud-client';

it('returns a Cloud connector ID that can be passed directly to Test', async () => {
    const previousWorkspace = getActiveWorkspaceId();
    const workspace = { id: 'connectors-test', name: 'Connectors' };
    const input = { name: 'Notes', url: 'https://notes.example.test/mcp', signIn: 'none' as const };
    const id = '11111111-1111-4111-8111-111111111111';
    const tested = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async (_url: string, { body }: { body: string }) => {
        const request = JSON.parse(body);
        if (request.operation === 'add') return Response.json({ ...input, id, revision: 'registration-revision' });
        if (request.operation === 'test') {
            tested(request.id);
            return Response.json({});
        }
        return Response.json({ connectors: [], canManage: true });
    }));
    setActiveWorkspaceDb(workspace.id);
    const stop = startCloudConnectors(ref({ authenticated: true, user: { id: 'owner' }, workspace }));
    try {
        const api = useConnectors();
        await expect(api.testConnector(await api.addCloudConnector(input))).resolves.toBe('ready');
        expect(tested).toHaveBeenCalledExactlyOnceWith(id);
    } finally {
        stop();
        setActiveWorkspaceDb(previousWorkspace);
        vi.unstubAllGlobals();
    }
});
