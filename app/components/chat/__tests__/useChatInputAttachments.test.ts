import { effectScope, ref } from 'vue';
import { describe, expect, it, vi } from 'vitest';
import { useChatInputAttachments } from '../chat-input/useChatInputAttachments';
import { persistAttachment } from '../file-upload-utils';

vi.mock('../file-upload-utils', async importOriginal => ({
    ...await importOriginal<typeof import('../file-upload-utils')>(),
    persistAttachment: vi.fn(),
}));

describe('attachment intake cancellation', () => {
    it.each(['owner change', 'disposal'])('settles draft entries and skips queued files on %s', async reason => {
        const scope = effectScope();
        const tab = ref('first');
        const intake = scope.run(() => useChatInputAttachments({
            maxFiles: 10, ownerKey: () => tab.value, onImageAdd: vi.fn(), onImageRemove: vi.fn(),
        }))!;
        const upload = Promise.withResolvers<void>();
        vi.mocked(persistAttachment).mockReset().mockReturnValue(upload.promise);
        const files = Array.from({ length: 5 }, (_, i) => new File(['test'], `${i}.png`, { type: 'image/png' }));
        const paste = intake.handlePaste({
            preventDefault: vi.fn(),
            clipboardData: { items: files.map(file => ({ type: file.type, getAsFile: () => file })) },
        } as unknown as ClipboardEvent);
        const pending = files.slice(1).map(file => intake.processAttachment(file));
        const draft = [...intake.attachments.value];
        try {
            expect(draft).toHaveLength(5);
            expect(draft.every(file => file.status === 'pending')).toBe(true);
            if (reason === 'disposal') scope.stop();
            else tab.value = 'second';
            for (const file of draft) {
                expect(file.status).toBe('error');
                expect(file.error).toMatch(/cancelled/i);
            }
        } finally {
            upload.resolve();
            await Promise.all([paste, ...pending]);
            scope.stop();
        }
        expect(persistAttachment).toHaveBeenCalledTimes(5);
    });
});
