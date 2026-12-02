import Dexie from 'dexie';
import { setKvByName } from '~/db/kv';
import { chatToolPreferenceKey } from '~/utils/chat/tool-preferences';
import { useToolRegistry } from '~/utils/chat/tool-registry';
import { setHookEngine } from '~/core/hooks/useHooks';
import { createTypedHookEngine } from '~/core/hooks/typed-hooks';
import { createHookEngine } from '~/core/hooks/hooks';
import { connectorApproval, connectorApprovalSchema } from '~~/shared/chat/cloud-connectors';
import { showConnectorApproval, activeConnectorReview, type ConnectorReviewContext } from '../action-review';
import { expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { useConnectors } from '~/composables/connectors/useConnectors';
import { evictWorkspaceDb, getActiveWorkspaceId, setActiveWorkspaceDb } from '~/db/client';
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

it('delivers a confirmed MCP job outcome after Stop without mounting a chat card', async () => {
    const previousWorkspace = getActiveWorkspaceId();
    const workspace = { id: crypto.randomUUID(), name: 'Async jobs' };
    const db = setActiveWorkspaceDb(workspace.id);
    const connectorId = crypto.randomUUID(), grant = crypto.randomUUID(), revision = crypto.randomUUID();
    const tool = 'or3_connector_' + crypto.randomUUID();
    const threadId = 'thread', card = { messageId: 'message', callId: 'call' };
    const target = { connectorId, toolName: tool, threadId, requestId: crypto.randomUUID() };
    const approval = { ...target, revision, grant, service: 'Exports', action: 'Export', alwaysAsk: true };
    const preview = connectorApproval(approval);
    const approvalTarget = connectorApprovalSchema.parse(JSON.parse(preview));
    const action = { name: 'export', label: 'Export', description: 'Export data', parameters: { type: 'object' },
        toolName: tool, readOnly: false };
    const status = Promise.withResolvers<Response>();
    const hooks = createTypedHookEngine(createHookEngine());
    setHookEngine(hooks);
    const completed = vi.fn();
    hooks.addAction('ai.tool.task:action:completed', completed);
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
        switch (JSON.parse(String(init.body)).operation) {
            case 'list': return Response.json({ connectors: [{ id: connectorId, grant, revision, name: 'Exports',
                status: 'ready', selectedActions: ['export'], actions: [action] }] });
            case 'prepare-action': return Response.json({ result: preview });
            case 'review-action': return Response.json({ result: JSON.stringify({ kind: 'connector-job', target, text: 'Queued' }) });
            case 'job-status': return status.promise;
            default: throw new Error('Unexpected connector request');
        }
    }));
    const stop = startCloudConnectors(ref({ authenticated: true, user: { id: 'owner' }, workspace }));
    try {
        await db.threads.put({ id: threadId, title: 'Origin', status: 'ready', created_at: 1,
            updated_at: 1, clock: 1, deleted: false, pinned: false, forked: false });
        await setKvByName(chatToolPreferenceKey(threadId), JSON.stringify({ enabled: true,
            tools: { ['or3_connector_grant_' + grant]: true } }), db);
        const controller = new AbortController();
        const context: ConnectorReviewContext = { workspaceId: workspace.id, subject: 'owner', threadId, ...card,
            requestId: 'turn', abortSignal: controller.signal, [showConnectorApproval]: async () => {
                activeConnectorReview(approvalTarget, card)?.choose('once');
            } };
        const reply = await useToolRegistry().executeTool(tool, '{}', context);
        expect(reply.result).toContain('connector-job');
        controller.abort();
        expect(completed).not.toHaveBeenCalled();
        status.resolve(Response.json({ state: 'complete', url: 'https://example.com/private' }));
        await vi.waitFor(() => expect(completed).toHaveBeenCalledExactlyOnceWith({
            workspaceId: workspace.id, threadId, ...card, requestId: 'turn', taskId: target.requestId,
            tool, source: 'mcp', runtime: 'client', outcome: 'complete',
        }));
    } finally {
        stop();
        setHookEngine(null);
        setActiveWorkspaceDb(previousWorkspace);
        evictWorkspaceDb(workspace.id);
        await Dexie.delete(db.name);
        vi.unstubAllGlobals();
    }
});
