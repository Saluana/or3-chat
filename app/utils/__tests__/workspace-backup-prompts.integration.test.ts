import 'fake-indexeddb/auto';
import { Blob as NodeBlob } from 'node:buffer';
import { it, expect, vi } from 'vitest';
import * as client from '~/db/client';
import { createPrompt, openPromptForEditing, softDeletePrompt } from '~/db/prompts';
import { cleanupHookBridge } from '~/core/sync/hook-bridge';
import { streamWorkspaceExportToWritable, importWorkspaceStream, validateBackupRow } from '~/utils/workspace-backup-stream';

vi.mock('~/core/hooks/useHooks', () => ({
    useHooks: () => ({
        applyFilters: async (_name: string, value: unknown) => value,
        doAction: async () => {},
    }),
}));

it.each(['active', 'trashed', 'titled', 'legacy-active', 'legacy-trashed'])('restores a local backup with prompt status %s', async (mode) => {
    const db = new client.Or3DB('or3-prompt-test-' + crypto.randomUUID());
    const spy = vi.spyOn(client, 'getDb').mockReturnValue(db);
    try {
        await db.open();
        const { id } = await createPrompt({
            title: 'Weekly summary',
            tags: ['Notes'],
            content: {
                type: 'doc',
                content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Summarize notes.' }] }],
            },
        });
        const editor = await openPromptForEditing(id);
        expect(editor).toBeDefined();
        await editor!.save({ title: mode === 'titled' ? 'Another title' : '' });
        if (mode.endsWith('trashed')) await softDeletePrompt(id);
        const row = await db.posts.get(id);
        expect(row).toMatchObject({
            title: mode === 'titled' ? 'Another title' : 'Untitled Prompt',
            deleted: mode.endsWith('trashed'),
        });
        // Simulate a backup made before the editor stopped saving blank titles.
        if (mode.startsWith('legacy-')) await db.posts.update(id, { title: '  ' });
        const chunks: Uint8Array<ArrayBuffer>[] = [];
        await streamWorkspaceExportToWritable({
            db,
            writable: new WritableStream<Uint8Array>({
                write(c) {
                    chunks.push(new Uint8Array(c));
                },
            }).getWriter(),
        });
        const file = new NodeBlob(chunks);
        await db.posts.delete(id);
        await importWorkspaceStream({
            db,
            file: file as unknown as Blob,
            clearTables: true,
            overwriteValues: true,
        });
        expect(await db.posts.get(id)).toEqual(row);
    } finally {
        spy.mockRestore();
        cleanupHookBridge(db.name, db);
        await db.delete();
    }
});

it.each([
    { postType: 'markdown', title: '' },
    { postType: 'prompt', title: null },
    { postType: 'prompt', title: '', created_at: 'unknown' },
])('still rejects malformed posts %o', (fields) => {
    const row = { id: 'post', created_at: 1, updated_at: 2, meta: '{}', ...fields };
    expect(() => validateBackupRow('posts', row)).toThrow('Invalid row in table "posts"');
});
