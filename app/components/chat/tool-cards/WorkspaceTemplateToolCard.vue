<script setup lang="ts">
import type { ToolCardContext } from '@or3/plugin-sdk/cards';
import WorkspaceTemplateEditor from '~/components/dashboard/templates/WorkspaceTemplateEditor.vue';

const props = defineProps<{ card: ToolCardContext }>();
const { data } = useSessionContext({ autoLoad: false });
const draft = computed(() => {
    if (props.card.status !== 'complete') return null;
    const value = props.card.result as { workspaceId?: unknown; cardId?: unknown } | null;
    if (typeof value?.cardId !== 'string' || data.value?.session?.role !== 'owner'
        || data.value.session.workspace?.id !== value.workspaceId) return null;
    return value.cardId;
});
</script>

<template>
    <WorkspaceTemplateEditor v-if="draft" :key="draft" :chat-draft-id="draft" />
    <p v-else-if="card.status === 'error'" class="text-sm text-muted">{{ card.error ?? 'The draft could not be saved.' }}</p>
</template>
