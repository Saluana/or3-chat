import { ref } from 'vue';

export const CHAT_QUEUE_PREFIX = 'or3:chat-queue:v1:';
export const chatQueueEpoch = ref(0);

/** Discard this browser tab's temporary queues on explicit sign-out, including unmounted chats. */
export function clearChatQueueSession() {
    try {
        for (let i = sessionStorage.length - 1; i >= 0; i--) {
            const key = sessionStorage.key(i);
            if (key?.startsWith(CHAT_QUEUE_PREFIX)) sessionStorage.removeItem(key);
        }
    } catch {
        // Storage can be blocked. Invalidate in-flight sends even then.
    }
    chatQueueEpoch.value++;
}
