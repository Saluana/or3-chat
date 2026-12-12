import { ref, watchEffect } from 'vue';
import { expect, it, vi } from 'vitest';
import { useMessageMarkdown } from '../useMessageMarkdown';

vi.mock('#app', () => ({ useNuxtApp: () => ({ $theme: { current: ref('light') } }) }));

it('renders once per changed assistant prefix and clears on a role change', () => {
    const message = ref({ role: 'assistant', text: 'Hello', pending: true });
    const { processedAssistantMarkdown } = useMessageMarkdown(message);
    const renders: string[] = [];
    const stop = watchEffect(() => { renders.push(processedAssistantMarkdown.value); }, { flush: 'sync' });
    try {
        for (const suffix of [' world', '!', ' ![photo](file-hash:abc123)']) {
            message.value.text += suffix;
            message.value = { ...message.value, pending: !message.value.pending };
        }
        expect(renders).toHaveLength(4);
        expect(renders[3]).toContain('![file-hash:abc123](data:image/gif');
        message.value.role = 'user';
        expect(renders.at(-1)).toBe('');
    } finally { stop(); }
});
