import { expect, it, vi } from 'vitest';
import { ref } from 'vue';
import Dexie from 'dexie';
import { getActiveWorkspaceId, setActiveWorkspaceDb, evictWorkspaceDb } from '~/db/client';
import { startCloudConnectors, cloudConnectors } from '../cloud-client';
import { createThreadInDb } from '~/db/threads';
import { setKvByName } from '~/db/kv';
import { chatToolPreferenceKey } from '~/utils/chat/tool-preferences';
import { useToolRegistry } from '~/utils/chat/tool-registry';
import { setHookEngine } from '~/core/hooks/useHooks';
import { createHookEngine } from '~/core/hooks/hooks';
import { createTypedHookEngine } from '~/core/hooks/typed-hooks';
import { activeConnectorReview, showConnectorApproval, type ConnectorReviewContext } from '../action-review';
import { cloudConnectorChangedText, connectorApproval, connectorApprovalSchema, connectorUncertainResult,
    type CloudConnectorRow } from '~~/shared/chat/cloud-connectors';
import { CONNECTOR_GRANT_PREFIX } from '~~/shared/chat/connector-tool-names';

it.each(['once', 'always', 'write', 'read', 'revoke', 'account', 'refresh-fails'] as const)(
    'checks the confirmed result before applying a catalog refresh (%s)', async mode => {
    const previousWorkspace = getActiveWorkspaceId();
    const workspace = `connector-refresh-${crypto.randomUUID()}`;
    setHookEngine(createTypedHookEngine(createHookEngine()));
    const db = setActiveWorkspaceDb(workspace);
    await db.open();
    const thread = await createThreadInDb(db, { title: 'Canva catalog refresh' });
    const registry = useToolRegistry();
    const name = `or3_connector_${crypto.randomUUID()}`;
    const revision = crypto.randomUUID();
    const nextRevision = crypto.randomUUID();
    const read = mode === 'read';
    const row: CloudConnectorRow = {
        id: crypto.randomUUID(), revision, name: 'Canva', url: 'https://example.test/mcp',
        anonymous: false, signIn: true, disconnectPending: false, retired: false,
        grant: crypto.randomUUID(), account: 'Test account', accountId: 'test-account', status: 'ready',
        actions: [{ name: read ? 'get_job' : 'create_design', label: read ? 'Get job' : 'Create design',
            toolName: name, description: 'Test action', readOnly: read, alwaysAsk: !read && mode !== 'write',
            parameters: { type: 'object', properties: {} } }],
        selectedActions: [read ? 'get_job' : 'create_design'],
        actionModes: { [read ? 'get_job' : 'create_design']: mode === 'write' || read ? 'auto' : 'ask' },
        lastTestedAt: null, lastUsedAt: null,
    };
    await setKvByName(chatToolPreferenceKey(thread.id), JSON.stringify({ enabled: false,
        tools: { [CONNECTOR_GRANT_PREFIX + row.grant]: true } }), db);
    const output = JSON.stringify({ text: '{"job_id":"confirmed-job","status":"pending"}' });
    const target = { requestId: crypto.randomUUID(), connectorId: row.id, revision, grant: row.grant!,
        threadId: thread.id, toolName: name, service: 'Canva', action: 'Create design', alwaysAsk: false };
    let catalog = row;
    let dispatched = 0;
    const session = ref({ authenticated: true, user: { id: 'owner' }, workspace: { id: workspace, name: 'Test workspace' } });
    vi.stubGlobal('fetch', vi.fn(async (_url: string, { body }: { body: string }) => {
        const request = JSON.parse(body);
        if (request.operation === 'list') {
            if (mode === 'refresh-fails' && dispatched) return Response.json({}, { status: 503 });
            return Response.json({ connectors: [catalog], canManage: true });
        }
        if (request.operation === 'prepare-action') {
            expect(mode).not.toBe('write');
            return Response.json({ result: connectorApproval(target) });
        }
        if (request.operation === 'call' || request.operation === 'review-action') {
            dispatched++;
            catalog = { ...row, revision: nextRevision };
            if (mode === 'revoke') await setKvByName(chatToolPreferenceKey(thread.id), JSON.stringify({ enabled: false, tools: {} }), db);
            if (mode === 'account') session.value = { ...session.value, user: { id: 'another-owner' } };
            return Response.json({ result: output, catalogChanged: mode !== 'always' });
        }
        throw new Error(`Unexpected operation: ${request.operation}`);
    }));
    const stop = startCloudConnectors(session);
    try {
        await cloudConnectors.reload();
        const admitted = structuredClone(registry.getTool(name)!.definition);
        const context: ConnectorReviewContext = {
            subject: null, workspaceId: workspace, threadId: thread.id, messageId: 'message',
            callId: 'call', requestId: 'request', abortSignal: new AbortController().signal,
            [showConnectorApproval]: async preview => {
                const parsed = connectorApprovalSchema.safeParse(JSON.parse(preview));
                if (parsed.success && !parsed.data.approved)
                    activeConnectorReview(parsed.data, { messageId: 'message', callId: 'call' })!.choose(mode === 'always' ? 'always' : 'once');
            },
        };
        const result = await registry.executeTool(name, '{}', context, { definition: admitted });
        if (mode === 'revoke' || mode === 'account') {
            if (mode === 'revoke') expect(result.result).toBe(connectorUncertainResult());
            else expect(result.error).toBeDefined();
            expect(dispatched).toBe(1);
            return;
        }
        expect(result).toEqual({ result: output, toolName: name, timedOut: false });
        expect(dispatched).toBe(1);
        if (mode === 'refresh-fails') {
            await vi.waitFor(() => expect(cloudConnectors.error.value).toBeTruthy());
            return;
        }
        await vi.waitFor(() => expect(registry.getTool(name)?.definition.ui?.cloudConnector?.revision).toBe(nextRevision));
        const stale = await registry.executeTool(name, '{}', context, { definition: admitted });
        expect(stale.error).toBe(cloudConnectorChangedText);
        expect(dispatched).toBe(1);
    } finally {
        stop();
        setActiveWorkspaceDb(previousWorkspace);
        evictWorkspaceDb(workspace);
        await Dexie.delete(db.name);
        setHookEngine(null);
        vi.unstubAllGlobals();
    }
});
