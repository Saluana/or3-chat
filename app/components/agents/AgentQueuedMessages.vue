<script setup lang="ts">
/** Messages written while the agent was busy. The connector sends them, so the tab can be closed. */
import { useIcon } from '~/composables/useIcon';
import type { AgentQueuedMessage } from '~~/shared/agents/types';

const props = defineProps<{
    items: AgentQueuedMessage[];
    busy?: boolean;
    isChanging?: (id: string) => boolean;
}>();
const disabled = (id: string) => props.busy || props.isChanging?.(id);
const emit = defineEmits<{ send: [id: string]; edit: [id: string]; remove: [id: string] }>();

const waitIcon = useIcon('ui.wait');
const heldIcon = useIcon('ui.warning');
const editIcon = useIcon('ui.edit');
const fileIcon = useIcon('chat.attach');
const removeIcon = useIcon('ui.close');

/** An answer quotes its question, which would push the answer itself out of the row. */
const label = (item: AgentQueuedMessage) =>
    (item.text.replace(/^>.*$/gm, '').trim() || item.text).replace(/\s+/g, ' ').trim() || item.fileNames.join(', ');
const status = (item: AgentQueuedMessage) => ({
    sending: 'Sending…', waiting: 'Sends after this reply', unsure: 'May have been sent', held: 'Not sent',
})[item.state];
const settled = (item: AgentQueuedMessage) => item.state === 'held' || item.state === 'unsure';
</script>

<template>
    <ul class="agent-queue" aria-label="Queued messages" @click.stop>
        <li v-for="item in items" :key="item.id" class="agent-queue__row" :data-status="item.state">
            <UIcon :name="settled(item) ? heldIcon : waitIcon" class="agent-queue__icon" :title="status(item)" aria-hidden="true" />
            <span class="agent-queue__copy">
                <span class="agent-queue__text" :title="item.text">{{ label(item) }}</span>
                <span :class="item.state === 'waiting' ? 'sr-only' : 'agent-queue__status'">{{ status(item) }}</span>
            </span>
            <span v-if="item.text && item.fileNames.length" class="agent-queue__files" :title="item.fileNames.join(', ')">
                <UIcon :name="fileIcon" class="agent-queue__icon" aria-hidden="true" />
                {{ item.fileNames.length }}<span class="sr-only"> attached: {{ item.fileNames.join(', ') }}</span>
            </span>
            <template v-if="item.state !== 'sending'">
                <UButton v-if="settled(item)" type="button" color="neutral" variant="soft" size="xs" class="agent-queue__send"
                    :disabled="disabled(item.id)" :aria-label="item.state === 'unsure' ? 'Send again' : undefined" data-queue-send @click="emit('send', item.id)">Send</UButton>
                <UButton type="button" color="neutral" variant="ghost" size="xs" square class="agent-queue__button" :icon="editIcon"
                    :disabled="disabled(item.id)" aria-label="Edit queued message" title="Edit" @click="emit('edit', item.id)" />
                <UButton type="button" color="neutral" variant="ghost" size="xs" square class="agent-queue__button" :icon="removeIcon"
                    :disabled="disabled(item.id)" aria-label="Remove queued message" title="Remove" @click="emit('remove', item.id)" />
            </template>
        </li>
    </ul>
</template>

<style scoped>
.agent-queue { display: flex; max-height: 9rem; flex-direction: column; gap: 0.125rem; margin: 0; overflow-y: auto; list-style: none; }
.agent-queue__row { display: flex; min-width: 0; align-items: center; gap: 0.375rem; color: var(--md-on-surface); font-size: 0.8125rem; }
.agent-queue__icon { flex: none; width: 0.875rem; height: 0.875rem; color: var(--md-on-surface-variant); }
.agent-queue__row:is([data-status='held'], [data-status='unsure']) > .agent-queue__icon { color: var(--md-warning); }
.agent-queue__copy { display: flex; flex: 1; min-width: 0; flex-direction: column; line-height: 1.3; }
.agent-queue__text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.agent-queue__status { font-size: 0.75rem; color: var(--md-on-surface-variant); }
.agent-queue__files { display: inline-flex; flex: none; align-items: center; gap: 0.125rem; font-size: 0.75rem; color: var(--md-on-surface-variant); }
.agent-queue__send { flex: none; white-space: nowrap; }
.agent-queue__button { flex: none; justify-content: center; }
@media (pointer: coarse) { .agent-queue__button { min-width: 2.5rem; min-height: 2.5rem; } }
</style>
