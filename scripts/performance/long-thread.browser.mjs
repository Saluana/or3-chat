// Start bun run dev, then run node scripts/performance/long-thread.browser.mjs [port].
// Uses dev modules in an empty Chromium context. No provider calls or existing data.
import { chromium } from 'playwright';

const port = Number(process.argv[2] ?? 3000);
const browser = await chromium.launch();
try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${port}/robots.txt`);
    const results = await page.evaluate(async () => {
        const { setActiveWorkspaceDb } = await import('/_nuxt/db/client.ts');
        const { setHookEngine } = await import('/_nuxt/core/hooks/useHooks.ts');
        const { latestRetryUser } = await import('/_nuxt/db/messages.ts');
        const { useMultiPane } = await import('/_nuxt/composables/core/useMultiPane.ts');
        const { createChatViewProjection } = await import('/_nuxt/utils/chat/useAi-internal/viewProjection.ts');
        const { createBackgroundAttachmentCoordinator } = await import('/_nuxt/utils/chat/useAi-internal/backgroundAttachment.ts');
        const { buildOpenRouterMessagesForSend } = await import('/_nuxt/utils/chat/useAi-internal/messageBuild.ts');

        setHookEngine({ applyFilters: async (_, value) => value, doAction: async () => {} });
        const db = setActiveWorkspaceDb('bench-' + crypto.randomUUID());
        const results = [];
        async function measure(operation, rows, iterations, run) {
            await run();
            const times = [];
            for (let i = 0; i < iterations; i++) {
                const start = performance.now();
                await run();
                times.push(performance.now() - start);
            }
            times.sort((a, b) => a - b);
            results.push({ operation, rows, iterations, medianMs: Number(times[Math.floor(iterations / 2)].toFixed(2)) });
        }
        async function seed(rows) {
            for (let i = 0; i < rows.length; i += 1000) await db.messages.bulkPut(rows.slice(i, i + 1000));
        }
        const common = { deleted: false, clock: 1, created_at: 1, updated_at: 1 };
        try {
            for (const size of [100, 10000, 30000]) {
                const id = 'bench-' + size;
                const rows = Array.from({ length: size }, (_, i) => ({
                    ...common, id: id + '-m' + i, thread_id: id, index: i * 1000,
                    role: i % 2 ? 'assistant' : 'user', data: { content: 'sample ' + i + ' ' + 'a'.repeat(512) },
                }));
                await seed(rows);
                const view = createChatViewProjection(rows.map(row => ({ ...row, content: row.data.content })),
                    () => { throw Error('Unexpected streaming'); });
                const coordinator = createBackgroundAttachmentCoordinator({
                    view, threadIdRef: { value: id }, notificationUserId: { value: 'local' },
                    navigationRevision: () => 1, disposed: () => false, loading: { value: false },
                });
                await measure('Latest retry prompt', size, 7, async () => {
                    const row = await latestRetryUser(db, id);
                    if (row?.id !== rows.at(-2).id) throw Error('Incorrect retry target');
                });
                if (size <= 10000) await measure('Foreground reconciliation', size, size === 100 ? 7 : 3,
                    () => coordinator.reconcileForegroundGenerations());
            }

            const rows = [];
            const effectiveMessages = [];
            const base = { ...common, thread_id: 'tool-test' };
            for (let i = 0; i < 4000; i++) {
                const call = 'call' + i;
                const user = { ...base, id: 'u' + i, index: i * 3, role: 'user', data: { content: 'prompt ' + i } };
                const assistant = { ...base, id: 'a' + i, index: i * 3 + 1, role: 'assistant', data: {
                    content: 'checking', tool_calls: [{ id: call, name: 'lookup', args: '{}', status: 'pending', text_offset: 8 }],
                } };
                const tool = { ...base, id: 't' + i, index: i * 3 + 2, role: 'tool', data: {
                    content: 'result ' + i + ' ' + 'a'.repeat(512), parent_assistant_id: assistant.id,
                    tool_call_id: call, tool_name: 'lookup',
                } };
                rows.push(user, assistant, tool);
                effectiveMessages.push({ ...user, content: user.data.content },
                    { ...assistant, content: assistant.data.content,
                        tool_calls: [{ id: call, type: 'function', function: { name: 'lookup', arguments: '{}' } }] },
                    { ...tool, content: tool.data.content, tool_call_id: call, name: 'lookup' });
            }
            await seed(rows);
            const pane = useMultiPane();
            await measure('Tool-heavy pane load', rows.length, 5, async () => {
                const loaded = await pane.loadMessagesFor(base.thread_id);
                if (loaded.length !== rows.length || loaded.at(-2).data.tool_calls[0].result !== rows.at(-1).data.content)
                    throw Error('Incorrect pane projection');
            });
            await measure('Tool request preparation', rows.length, 5, async () => {
                const built = await buildOpenRouterMessagesForSend({ effectiveMessages, assistantHashes: [] });
                if (built.length !== rows.length || built.at(-1).tool_call_id !== 'call3999')
                    throw Error('Incorrect tool replay');
            });
            return results;
        } finally {
            setActiveWorkspaceDb(null);
            await db.delete();
        }
    });
    console.table(results);
} finally {
    await browser.close();
}
