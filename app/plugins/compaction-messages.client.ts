import { defineAsyncComponent } from 'vue';
import { registerMessageRenderer } from '~/composables/chat/message-renderers';
import type { UiChatMessage } from '~/utils/chat/uiMessages';
import { registerComposerAction } from '~/composables/sidebar/useComposerActions';
import { registerThreadHistoryAction } from '~/composables/threads/useThreadHistoryActions';
import { getWorkspaceGeneration } from '~/db/client';
import { isThreadCompactionActive } from '~/utils/chat/compaction/locks';

const ContextCompactionCard = defineAsyncComponent(() => import('~/components/chat/ContextCompactionCard.vue'));

export default defineNuxtPlugin(() => {
    const handle = registerMessageRenderer({
        id: 'or3:context-compaction',
        match: (message) => {
            const row = message as UiChatMessage;
            return row.role === 'system' && Boolean(row.compaction);
        },
        component: ContextCompactionCard,
    });
    const composer = registerComposerAction({ id: 'or3:compact-thread', icon: 'i-lucide-fold-vertical',
        tooltip: 'Continue in a new chat with a clean handoff', label: 'Continue in new chat', order: 190,
        visible: (ctx) => Boolean(ctx.threadId && ctx.compactThread),
        disabled: (ctx) => Boolean(ctx.isLoading || ctx.isStreaming || ctx.compactionBlockedReason),
        handler: async (ctx) => { await ctx.compactThread?.(); } });
    const history = registerThreadHistoryAction({ id: 'or3:compact-thread-history', icon: 'i-lucide-fold-vertical', label: 'Continue in new chat', order: 190,
        disabledReason: ({ threadId }) => isThreadCompactionActive(threadId) ? 'A compaction is already active for this conversation.' : undefined,
        inspectDisabledReason: async ({ document }) => {
            const generation = getWorkspaceGeneration();
            const unavailable = 'Conversation history is unavailable. Open it and retry explicitly.';
            const module = await import('~/db/compaction').catch(() => undefined);
            if (!module || generation !== getWorkspaceGeneration()) return unavailable;
            try { await module.inspectCompactionSource(document.id); return undefined; }
            catch (error) { return error instanceof module.CompactionError ? error.message : unavailable; }
        },
        handler: async ({ document }) => {
            const generation = getWorkspaceGeneration();
            const { inspectCompactionSource } = await import('~/db/compaction');
            if (generation !== getWorkspaceGeneration() || isThreadCompactionActive(document.id)) return;
            await inspectCompactionSource(document.id);
            if (generation !== getWorkspaceGeneration()) return;
            window.dispatchEvent(new CustomEvent('or3:compact-thread', {
                detail: { threadId: document.id, generation },
            }));
        },
    });
    if (import.meta.hot) import.meta.hot.dispose(() => { handle.dispose(); composer.dispose(); history.dispose(); });
});
