import { beforeEach, describe, expect, it } from 'vitest';
import { getDb } from '../client';
import { openTestWorkspace } from './fixtures/workspace';
import { installTestHooksWithActionMock } from './fixtures/hooks';
import { hardDeleteAttachment, softDeleteAttachment } from '../attachments';

let hooks: ReturnType<typeof installTestHooksWithActionMock>;
beforeEach(async () => {
    hooks = installTestHooksWithActionMock();
    await openTestWorkspace('url-attachment');
    await getDb().attachments.put({ id: 'url', name: 'example', type: 'url', url: 'https://example.com/file',
        created_at: 1, updated_at: 1, deleted: false, clock: 1 });
});

describe('URL attachment deletion', () => {
    // Plugin callbacks may await unrelated work. Only storage reads/writes
    // belong in the transaction, and completion hooks run after its commit.
    it.each(['soft', 'hard'] as const)('commits %s deletion with asynchronous hooks', async kind => {
        hooks.doAction.mockImplementation(async name => {
            await new Promise(resolve => setTimeout(resolve, 0));
            if (name.endsWith(':after')) throw new Error('Notification failed');
        });
        await expect(kind === 'soft' ? softDeleteAttachment('url') : hardDeleteAttachment('url')).resolves.not.toThrow();
        const row = await getDb().attachments.get('url');
        if (kind === 'soft') expect(row?.deleted).toBe(true);
        else expect(row).toBeUndefined();
    });
});
