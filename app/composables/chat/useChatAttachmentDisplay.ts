import { computed, type Ref } from 'vue';
import type { UploadedImage } from '~/components/chat/chat-input/types';

export function useChatAttachmentDisplay(
    attachments: Ref<UploadedImage[]>
) {
    const indexed = computed(() =>
        attachments.value.map((attachment, index) => ({
            ...attachment,
            index,
            // Equal file contents share a hash, but each selected preview has its own URL.
            key: attachment.url || `${index}:${attachment.name}`,
        }))
    );
    const imageAttachments = computed(() =>
        indexed.value
            .filter((attachment) => attachment.kind === 'image')
            .map((attachment, displayIndex) => ({
                ...attachment,
                displayIndex,
            }))
    );
    const fileAttachments = computed(() =>
        indexed.value.filter((attachment) => attachment.kind !== 'image')
    );

    return { imageAttachments, fileAttachments };
}
