import type { H3Event } from 'h3';
import { beforeEach, expect, it, vi } from 'vitest';
import type { ConnectorAccess } from '../access';
import { approveActions, createService, listConnectors, readCloudConnectorOffers, renameService, savePastedKey, setChatGrants, useService, verifyCloudConnectorTools } from '../service';
import { cloudConnectorDefinition } from '~~/shared/chat/cloud-connectors';
import { connectorFetch } from '../destination';
import type { SecretMeta } from '../../secrets/registry';

const { settings, vault } = vi.hoisted(() => ({
    settings: { get: vi.fn(), compareAndSet: vi.fn() },
    vault: { available: vi.fn(), inspect: vi.fn(), resolve: vi.fn(), put: vi.fn(), delete: vi.fn() },
}));
vi.mock('../../admin/stores/registry', () => ({ getWorkspaceSettingsStore: () => settings }));
vi.mock('../../secrets/registry', () => ({ getActiveSecretStore: () => vault }));
vi.mock('#imports', () => ({ useRuntimeConfig: () => ({ secrets: { namespace: 'connector-test' }, sync: { provider: 'basic-auth' } }) }));
vi.mock('../../utils/chat/canonical-history-context', () => ({
    canonicalHistoryContext: () => ({ read: async ({ thread_id }: { thread_id: string }) =>
        ({ status: 'ok', project_ownership: 'resolved', thread: { id: thread_id, deleted: false } }) }),
}));
// Stream verification resolves access from the session; tests act as the owner.
vi.mock('../access', async importOriginal => ({
    ...await importOriginal<typeof import('../access')>(),
    connectorAccess: () => owner,
}));
vi.mock('../destination', async importOriginal => ({
    ...await importOriginal<typeof import('../destination')>(),
    connectorFetch: vi.fn(),
}));

const event = {} as H3Event;
const owner: ConnectorAccess = { userId: 'owner', workspaceId: 'workspace', provider: 'basic-auth',
    authorize: async () => {}, canManage: true };
const signal = new AbortController().signal;
const original = { name: 'Notes', url: 'https://notes.example.test/mcp', requestId: '45bd48c6-f78f-498f-8896-742cc288f276' };
const oldKey = 'disposable-old-key';
const newKey = 'disposable-new-key';
const rows = new Map<string, string>();
type Entry = { value: string; meta: Pick<SecretMeta, 'ref' | 'state'> };
const entries = new Map<string, Entry>();
let fail: 'none' | 'member-start' | 'vault-before' | 'vault-after' | 'member-finish' | 'catalog' | 'delete';
let memberWrites: number;

beforeEach(() => {
    vi.resetAllMocks();
    rows.clear();
    entries.clear();
    fail = 'none';
    memberWrites = 0;
    settings.get.mockImplementation((_workspace: string, key: string) => rows.get(key) ?? null);
    settings.compareAndSet.mockImplementation((_workspace: string, key: string, previous: string | null, value: string) => {
        if ((rows.get(key) ?? null) !== previous || (fail === 'catalog' && key === 'chat.connectors.catalog')) return false;
        if (key.startsWith('chat.connectors.member.')) {
            memberWrites++;
            if ((fail === 'member-start' && memberWrites === 1) ||
                (fail === 'member-finish' && memberWrites >= 2)) throw new Error('Settings unavailable');
        }
        rows.set(key, value);
        return true;
    });
    vault.available.mockResolvedValue(true);
    vault.inspect.mockImplementation(async ({ scope }: { scope: { consumerId: string } }) => entries.get(scope.consumerId)?.meta ?? null);
    vault.resolve.mockImplementation(async ({ scope, selector }: { scope: { consumerId: string }; selector: { ref: SecretMeta['ref'] } }) => {
        const entry = entries.get(scope.consumerId);
        if (entry?.meta.state !== 'available' || entry.meta.ref.revision !== selector.ref.revision)
            throw Object.assign(new Error('Missing revision'), { code: 'not_found' });
        return entry;
    });
    vault.put.mockImplementation(async ({ scope, expectedRevision, value }: { scope: { consumerId: string }; expectedRevision: number; value: string }) => {
        const previous = entries.get(scope.consumerId);
        if ((previous?.meta.ref.revision ?? 0) !== expectedRevision)
            throw Object.assign(new Error('Revision changed'), { code: 'revision_conflict' });
        if (fail === 'vault-before') throw new Error('Vault unavailable');
        const meta = { ref: { id: scope.consumerId, revision: expectedRevision + 1 }, state: 'available' as const };
        entries.set(scope.consumerId, { meta, value });
        if (fail === 'vault-after') throw new Error('Vault response lost');
        return meta;
    });
    vault.delete.mockImplementation(async ({ scope, expectedRevision }: { scope: { consumerId: string }; expectedRevision: number }) => {
        const entry = entries.get(scope.consumerId);
        if (entry?.meta.ref.revision !== expectedRevision)
            throw Object.assign(new Error('Revision changed'), { code: 'revision_conflict' });
        if (fail === 'delete') throw new Error('Vault unavailable');
        entries.set(scope.consumerId, { value: '', meta: {
            state: 'deleted', ref: { ...entry.meta.ref, revision: expectedRevision + 1 },
        } });
    });
    vi.mocked(connectorFetch).mockImplementation(async (_url, init) => {
        if (typeof init?.body !== 'string') return new Response(null, { status: 204 });
        const rpc = JSON.parse(init.body) as { id?: number; method: string };
        if (rpc.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: rpc.id, result: {
            protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'notes', version: '1.0' },
        } });
        if (rpc.method === 'tools/list') return Response.json({ jsonrpc: '2.0', id: rpc.id, result: { tools: [{
            name: 'search_notes', annotations: { readOnlyHint: true },
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        }] } });
        return new Response(null, { status: 202 });
    });
});

const list = async () => (await listConnectors(event, owner)).connectors;

it.each([
    ['member-start', oldKey],
    ['vault-before', oldKey],
    ['vault-after', newKey],
    ['member-finish', newKey],
] as const)('keeps the matching credential and grant when replacement hits %s', async (failure, activeKey) => {
    const { id } = await createService(event, owner, original);
    await savePastedKey(event, owner, id, oldKey, signal);
    const [previous] = await list();
    expect(previous?.status).toBe('ready');
    memberWrites = 0;
    fail = failure;
    await savePastedKey(event, owner, id, newKey, signal, { grant: previous!.grant!, revision: previous!.revision })
        .catch(() => undefined);

    const [active] = await list();
    expect(active).toMatchObject({ id, status: 'ready', disconnectPending: false, grant: expect.any(String) });
    if (activeKey === oldKey) expect(active?.grant).toBe(previous?.grant);
    else expect(active?.grant).not.toBe(previous?.grant);
    vi.mocked(connectorFetch).mockClear();
    await expect(useService(event, { ...owner, canManage: false }, id, signal)).resolves.toBeDefined();
    expect(vi.mocked(connectorFetch).mock.calls.some(([, init]) =>
        new Headers(init?.headers).get('authorization') === 'Bearer ' + activeKey)).toBe(true);
});

// Failure inventory: a first-send enable arriving after an explicit opt-out
// can restore access if the grant endpoint treats it as a fresh picker choice.
it('preserves an explicit Cloud thread opt-out against a late first-turn handoff', async () => {
    const { id } = await createService(event, owner, { ...original, signIn: 'none' });
    await useService(event, owner, id, signal);
    const [row] = await list();
    await approveActions(event, owner, id, row!.revision, ['search_notes']);
    const entries = [{ id, grant: row!.grant!, enabled: true }];
    await setChatGrants(event, owner, 'thread', [{ ...entries[0]!, enabled: false }], signal);
    await expect(setChatGrants(event, owner, 'thread', entries, signal, true)).rejects.toMatchObject({ statusCode: 409 });
    expect(rows.get('chat.connectors.grants.owner.thread')).toBe('{}');
    await expect(setChatGrants(event, owner, 'thread', entries, signal)).resolves.toBeUndefined();
});

it('replays a lost Add response only for the originating request and member', async () => {
    const { id } = await createService(event, owner, original);
    await expect(createService(event, owner, original)).resolves.toMatchObject({ id });
    await expect(createService(event, { ...owner, userId: 'other' }, original)).rejects.toMatchObject({ statusCode: 409 });
    expect((await list()).map(row => row.id)).toEqual([id]);
});

it('keeps the original catalog and credential until correction commits, then cleans up on retry', async () => {
    const { id } = await createService(event, owner, original);
    await savePastedKey(event, owner, id, oldKey, signal);
    const [previous] = await list();
    const replacement = { ...original, url: 'https://corrected.example.test/mcp', replaces: { id, revision: previous!.revision } };
    const duplicate = { name: 'Already added', url: 'https://existing.example.test/mcp' };
    await createService(event, owner, duplicate);
    for (const [url, statusCode] of [['file:///mcp', 400], [duplicate.url, 409]] as const)
        await expect(createService(event, owner, { ...replacement, url })).rejects.toMatchObject({ statusCode });
    fail = 'catalog';
    await expect(createService(event, owner, replacement)).rejects.toMatchObject({ statusCode: 409 });
    expect(await list()).toContainEqual(previous);
    expect(entries.get('@or3.connector.' + id)?.meta.state).toBe('available');

    fail = 'delete';
    await expect(createService(event, owner, replacement)).rejects.toMatchObject({ statusCode: 503 });
    const committed = (await list()).find(row => row.url === replacement.url);
    expect(committed).toMatchObject({ retired: false });
    expect((await list()).find(row => row.id === id)).toMatchObject({ retired: true });

    fail = 'none';
    await expect(createService(event, owner, replacement)).resolves.toMatchObject({ id: committed?.id });
    expect((await list()).filter(row => row.name === original.name).map(row => row.id)).toEqual([committed?.id]);
    expect(entries.get('@or3.connector.' + id)?.meta.state).toBe('deleted');
});

// Failure inventory: a tab that has not seen a rename sends the old description and the
// stream is refused for every message; a changed schema must still be refused.
it('accepts a connector tool described with an old name and sends the current description', async () => {
    const { id } = await createService(event, owner, { ...original, signIn: 'none' });
    await useService(event, owner, id, signal);
    const [row] = await list();
    await approveActions(event, owner, id, row!.revision, ['search_notes']);
    await setChatGrants(event, owner, 'thread', [{ id, grant: row!.grant!, enabled: true }], signal);
    const [offer] = (await readCloudConnectorOffers(event, owner, 'thread', signal)).values();
    const stale = cloudConnectorDefinition(offer!.action, 'Notes');
    const [approved] = await list();
    await renameService(event, owner, id, approved!.revision, 'Team Notes');

    const [sent] = await verifyCloudConnectorTools(event, null, 'thread', [stale]) as typeof stale[];
    expect(sent!.function.description).toMatch(/^Team Notes connector: /);
    const altered = { ...stale, function: { ...stale.function, parameters: { type: 'object', properties: { extra: { type: 'string' } } } } };
    await expect(verifyCloudConnectorTools(event, null, 'thread', [altered])).rejects.toMatchObject({ statusCode: 403 });
});
