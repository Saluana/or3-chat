import { describe, expect, it } from 'vitest';
import { createAgentSession } from '../useAgentSession';
import { agentBinding, agentThread, fakeConnector, THREAD } from './fake-connector';

async function setup(thread = agentThread(), binding = agentBinding()) {
    const connector = fakeConnector({ binding, threads: [thread] });
    connector.detail.thread = thread;
    connector.detail.queue = [];
    const session = createAgentSession({ transport: connector.transport });
    await session.connect();
    return { session, connector, start: () => session.newSession(binding.id) };
}

const created = { ok: true, threadId: 'thread-new' };
describe('New chat', () => {
    it('can reuse an opened chat with model metadata and the same remembered folder', async () => {
        const folder = { ...agentBinding().workingDirectory, path: '/work' };
        const { start, session, connector } = await setup(agentThread({ infoSeq: 7, workingDirectory: folder }), agentBinding({ lastFolder: folder }));
        await session.openThread(THREAD);
        expect(await start()).toEqual({ ok: true, threadId: THREAD });
        expect(connector.calls.some(c => c.method === 'POST')).toBe(false);
    });

    it('does not reuse an empty chat with a one-off folder', async () => {
        const { session, connector, start } = await setup();
        const folder = { ...agentBinding().workingDirectory, path: '/work', isDefaultSafeDir: false };
        connector.on('POST /api/threads/' + THREAD + '/folder', () => ({
            thread: agentThread({ infoSeq: 5, workingDirectory: folder }), binding: agentBinding(),
        }));
        await session.chooseFolder(THREAD, 'choose');
        expect(await start()).toEqual(created);
    });

    it('uses the folder just remembered without waiting for a snapshot', async () => {
        const { session, connector, start } = await setup();
        const folder = { ...agentBinding().workingDirectory, path: '/work', isDefaultSafeDir: false };
        connector.detail.thread = agentThread({ infoSeq: 5, workingDirectory: folder });
        connector.on('POST /api/threads/' + THREAD + '/folder', () => ({
            thread: connector.detail.thread, binding: agentBinding({ lastFolder: folder }),
        }));
        await session.chooseFolder(THREAD, 'remember');
        expect(await start()).toEqual({ ok: true, threadId: THREAD });
    });

    it('always forks into a separate chat', async () => {
        const { session, connector } = await setup();
        session.state.modelCatalogs[THREAD] = { models: [], canFork: true };
        connector.on('POST /api/threads/' + THREAD + '/fork', () => ({ thread: agentThread({ id: 'fork' }) }));
        expect(await session.forkThread(THREAD)).toEqual({ ok: true, threadId: 'fork' });
    });

    it.each([
        ['renamed', { title: 'Plans' }], ['locked', { titleLocked: true }], ['archived', { archived: true }],
        ['updated', { updatedAt: 2 }], ['remote', { remoteSessionId: 'acp' }],
        ['channel', { channelConversationId: 'channel' }], ['another agent', { bindingId: 'other' }],
        ['fork', { previousThreadId: 'old' }], ['context', { summaryText: 'hello' }],
        ['another folder', { workingDirectory: { ...agentBinding().workingDirectory, path: '/work' } }],
        ['unread', { unreadCount: 1 }], ['another workspace', { workspaceId: 'elsewhere' }],
    ] as const)('skips %s', async (_, patch) => {
        const { start } = await setup(agentThread(patch));
        expect(await start()).toEqual(created);
    });

    it.each(['text', 'attachment', 'large text'])('protects unsent %s', async kind => {
        const { session, start } = await setup();
        session.setDraft(THREAD, { text: kind === 'text' ? 'hello' : '',
            attachments: kind === 'attachment' ? [{}] : [], largeTexts: kind === 'large text' ? [{}] : [] });
        expect(await start()).toEqual(created);
    });

    it.each(['messages', 'queue', 'turns', 'approvals', 'partials'])('checks remote %s even before opening', async key => {
        const { connector, start } = await setup();
        Object.assign(connector.detail, { [key]: [{}] });
        expect(await start()).toEqual(created);
    });

    it('does not guess when the detail cannot be verified', async () => {
        const { connector, start } = await setup();
        connector.on('GET /api/threads/' + THREAD + '/messages', () => { throw Error(); });
        expect(await start()).toEqual(created);
    });

    it('rechecks drafts after the read', async () => {
        const { session, start } = await setup();
        const pending = start();
        session.setDraft(THREAD, { text: 'new', attachments: [], largeTexts: [] });
        expect(await pending).toEqual(created);
    });

    it('ignores a workspace switch during the read', async () => {
        const { session, start, connector } = await setup();
        const pending = start();
        session.disconnect('scope');
        expect(await pending).toMatchObject({ ok: false });
        expect(connector.calls.some(c => c.method === 'POST')).toBe(false);
    });

    it('coalesces simultaneous creation from multiple controls', async () => {
        const { start, connector } = await setup(agentThread({ titleLocked: true }));
        expect(await Promise.all([start(), start()])).toEqual([created, created]);
        expect(connector.calls.filter(c => c.path === '/api/threads')).toHaveLength(1);
    });
});
