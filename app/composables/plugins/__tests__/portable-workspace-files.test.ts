import { expect, it, vi } from 'vitest';
import { uploadRef } from '~~/shared/chat/upload-references';
import { images } from '~~/shared/or-media/__tests__/fixtures';
import type { MediaModel } from '~~/shared/or-media/catalog';
import type { WorkspaceOperationScope } from '~/utils/chat/workspace-access';
import type { ToolExecutionContext } from '~/utils/chat/types';
import { collectReferences, prepareReferenceAccess } from '~/utils/or-media/references';
import { resolvePortableChatFileIds } from '../portable-workspace-files';

const history = vi.hoisted(() => vi.fn());
vi.mock('~/utils/chat/compaction/history', () => ({ resolveThreadProjection: history }));
vi.mock('~/db/files', () => ({ getFileBlob: async () => new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0])]) }));
vi.mock('~/db/workspace-files', () => ({ workspaceFileId: (hash: string) => 'workspace-file-' + hash.replace(':', '-') }));

it('limits earlier uploads to host media in both prepared and direct calls', async () => {
    const hash = 'sha256:' + 'a'.repeat(64);
    const user = { role: 'user', id: 'u', thread_id: 't', data: { content: 'workspace-file-abc' }, file_hashes: '[]' };
    const assistant = { role: 'assistant', thread_id: 't', data: { turn_id: 'u' } };
    const scope = { assertCurrent() {}, db: { messages: { get: async (id: string) => id === 'u' ? user : assistant },
        file_meta: { get: async () => ({ size_bytes: 12 }) } } } as unknown as WorkspaceOperationScope;
    const context = { messageId: 'a', threadId: 't' } as ToolExecutionContext;
    history.mockResolvedValue({ messages: [{ ...user, id: 'old', file_hashes: [hash] }, user] });
    const label = await uploadRef('t', hash);
    for (const ref of [label, 'latest:upload', 'attachment:1'])
        await expect(resolvePortableChatFileIds(scope, context, [ref])).rejects.toThrow('Attach the file');
    expect(history).not.toHaveBeenCalled();
    for (const ref of [label, 'latest:upload']) {
        const args = { prompt: 'edit', references: [ref] };
        const prepared = ref === label ? await prepareReferenceAccess(scope, context, args) : undefined;
        const result = await collectReferences(images, args, scope, context, { parameters: {} } as MediaModel, prepared);
        expect(result.refs[ref]).toMatch(/^data:image\/png/);
    }
    user.file_hashes = JSON.stringify([hash]);
    await expect(resolvePortableChatFileIds(scope, context, ['attachment:1', 'workspace-file-abc']))
        .resolves.toEqual(['workspace-file-sha256-' + 'a'.repeat(64), 'workspace-file-abc']);
});
