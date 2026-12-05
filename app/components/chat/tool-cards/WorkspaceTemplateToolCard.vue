<script setup lang="ts">
import { computed } from 'vue';
import type { ToolCardContext } from '@or3/plugin-sdk/cards';
import WorkspaceTemplateEditor from '~/components/dashboard/templates/WorkspaceTemplateEditor.vue';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import { useSavedToolCardResult } from '~/composables/chat/useSavedToolCardResult';
import { parseCardData } from '~/utils/chat/tool-card-context';

const props = defineProps<{ card: ToolCardContext }>();
const { data } = useSessionContext({ autoLoad: false });
const { result, unavailable } = useSavedToolCardResult(() => props.card);
const draft = computed(() => {
    if (props.card.status !== 'complete') return null;
    const saved = result.value;
    const value = (typeof saved === 'string' ? parseCardData(saved) : saved) as {
        workspaceId?: unknown;
        cardId?: unknown;
    } | null;
    if (typeof value?.cardId !== 'string' || data.value?.session?.role !== 'owner'
        || data.value.session.workspace?.id !== value.workspaceId) return null;
    return value.cardId;
});
</script>

<template>
    <WorkspaceTemplateEditor v-if="draft" :key="draft" :chat-draft-id="draft" />
    <p v-else-if="card.status === 'error'" class="text-sm text-muted">{{ card.error ?? 'The draft could not be saved.' }}</p>
    <p v-else-if="unavailable" class="text-sm text-muted" role="status">The saved draft result is unavailable. Try again after sync finishes.</p>
</template>
