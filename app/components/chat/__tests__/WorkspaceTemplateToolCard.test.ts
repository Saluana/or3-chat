import { mount } from '@vue/test-utils';
import { afterEach, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { prepareToolResultStorage } from '~~/shared/chat/tool-result-artifact';
import { getDb, setActiveWorkspaceDb } from '~/db/client';
import { createToolCardContext } from '~/utils/chat/tool-card-context';
import WorkspaceTemplateEditor from '~/components/dashboard/templates/WorkspaceTemplateEditor.vue';
import WorkspaceTemplateToolCard from '../tool-cards/WorkspaceTemplateToolCard.vue';

const workspaceId = 'template-tool-card';
const session = ref({ session: { role: 'owner', workspace: { id: workspaceId } } });
vi.mock('~/composables/auth/useSessionContext', async original => ({
    ...await original<typeof import('~/composables/auth/useSessionContext')>(),
    useSessionContext: () => ({ data: session }),
}));
vi.mock('~/components/dashboard/templates/WorkspaceTemplateEditor.vue', () => ({
    default: { props: ['chatDraftId'], template: '<div />' },
}));

afterEach(() => {
    setActiveWorkspaceDb(null);
});

it.each(['inline', 'stored'])('opens the matching editor for a completed %s draft result', async mode => {
    setActiveWorkspaceDb(workspaceId);
    const draftId = crypto.randomUUID();
    const callId = crypto.randomUUID();
    const result = JSON.stringify({ workspaceId, cardId: draftId });
    const storage = await prepareToolResultStorage(result, { threadId: 'thread', parentAssistantId: 'assistant', callId });
    const context = createToolCardContext({
        call: { name: 'edit_workspace_template', id: callId, status: 'complete', result: mode === 'stored' ? storage.result : result },
        messageId: 'assistant',
        state: null,
        theme: { mode: 'light', tokens: {} },
        setState: async () => ({ ok: true, value: undefined }),
        send: async () => ({ ok: true, value: undefined }),
        openLink: async () => ({ ok: true, value: undefined }),
    });
    const wrapper = mount(WorkspaceTemplateToolCard, { props: { card: context.card } });
    try {
        if (mode === 'stored') {
            expect(wrapper.findComponent(WorkspaceTemplateEditor).exists()).toBe(false);
            await getDb().kv.bulkPut(storage.rows);
        }
        await vi.waitFor(() => expect(wrapper.getComponent(WorkspaceTemplateEditor).props('chatDraftId')).toBe(draftId));
    } finally {
        wrapper.unmount();
        context.dispose();
    }
});
