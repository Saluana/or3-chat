import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import handler from '../home-connector.post';

const uuid = () => crypto.randomUUID();
const connector = { id: uuid(), tool: 'search', args: {}, bindings: [{ path: 'title' }] };
const block = { kind: 'generated', id: uuid(), assetId: uuid(), connector };
const original = { blockId: block.id, assetId: block.assetId, connector, toolName: 'search_notes',
    grant: uuid(), revision: uuid(), preview: false };
let body = original;
let approval = 'widget';
let user = 'member';
const call = vi.fn().mockResolvedValue({ result: '{":title":["A"]}' });
vi.mock('h3', () => ({ defineEventHandler: (fn: unknown) => fn, getHeader: () => approval }));
vi.mock('../../../connectors/access', () => ({
    connectorRequestAccess: () => ({ userId: 'member', workspaceId: 'ws' }), denied: () => Error('Denied'),
}));
vi.mock('../../../connectors/service', () => ({ useService: (...args: unknown[]) => call(...args) }));
vi.mock('../../../utils/security/cloud-mutation', () => ({ requireCloudMutation: vi.fn() }));
vi.mock('../../../utils/security/limited-json-body', () => ({ readLimitedJsonBody: () => body }));
vi.mock('../_helpers', () => ({ requireWorkspaceSession: () => ({ user: { id: user }, workspace: { id: 'ws' } }) }));
vi.mock('../../../workspaces/chat-home', () => ({ readWorkspaceHome: () => ({
    canEdit: false, layout: { rows: [{ cells: [{ blocks: [block] }] }] },
}) }));
const run = () => handler({ node: { res: new EventEmitter() } } as never);
it('allows only the exact published read for the current member and requires an approval header', async () => {
    await expect(run()).resolves.toEqual({ values: { ':title': ['A'] } });
    for (const change of [{ preview: true }, { assetId: uuid() }, { blockId: uuid() },
        { connector: { ...connector, args: { other: true } } }, { connector: { ...connector, tool: 'different' } }]) {
        body = { ...original, ...change };
        await expect(run()).rejects.toThrow('Denied');
    }
    body = original;
    user = 'other';
    await expect(run()).rejects.toThrow('Denied');
    user = 'member';
    approval = '';
    await expect(run()).rejects.toThrow('Denied');
    expect(call).toHaveBeenCalledTimes(1);
});
