<script setup lang="ts">
/** The host owns delivery. Both ordinary chats and agent conversations use the same rows. */
import '../agents/agent-notice.css';
import { useIcon } from '~/composables/useIcon';
import type { AgentQueuedMessage } from '~~/shared/agents/types';

const props = withDefaults(defineProps<{
    items: AgentQueuedMessage[];
    busy?: boolean;
    editing?: string;
    disableSend?: boolean;
    sendNow?: boolean;
    isChanging?: (id: string) => boolean;
}>(), { sendNow: undefined });
const disabled = (id: string) => props.busy || props.isChanging?.(id);
const emit = defineEmits<{ send: [id: string]; edit: [id: string]; remove: [id: string] }>();

const waitIcon = useIcon('ui.wait');
const heldIcon = useIcon('glyph.pause');
const unsureIcon = useIcon('ui.warning');
const sendIcon = useIcon('glyph.arrow-right');
const editIcon = useIcon('ui.edit');
const fileIcon = useIcon('chat.attach');
const removeIcon = useIcon('ui.close');

/** An answer quotes its question, which would push the answer itself out of the row. */
const label = (item: AgentQueuedMessage) =>
    (item.text.replace(/^>.*$/gm, '').trim() || item.text).replace(/\s+/g, ' ').trim() || item.fileNames.join(', ');
const status = (item: AgentQueuedMessage) => ({
    sending: 'Sending…', waiting: 'Sends after this reply', unsure: 'May have been sent', held: 'Not sent',
})[item.state];
const sendLabel = (item: AgentQueuedMessage) => item.state === 'waiting' ? 'Send now'
    : item.state === 'unsure' ? 'Send again' : 'Send queued message';
</script>

<template>
    <ul class="agent-queue" aria-label="Queued messages" @click.stop>
        <li v-for="item in items" :key="item.id" class="agent-queue__row" :data-status="item.state">
            <slot v-if="editing === item.id || item.editId" name="editor" :item="item" :busy="disabled(item.id)" />
            <template v-else>
                <UIcon :name="item.state === 'unsure' ? unsureIcon : item.state === 'held' ? heldIcon : waitIcon"
                    class="agent-queue__icon" :title="status(item)" aria-hidden="true" />
                <span class="agent-queue__copy">
                    <span class="agent-queue__text" :title="item.text || item.fileNames.join(', ')">{{ label(item) }}</span>
                    <span :class="item.state === 'waiting' || item.state === 'held' ? 'sr-only' : 'agent-queue__status'">{{ status(item) }}</span>
                </span>
                <span v-if="item.text && item.fileNames.length" class="agent-queue__files" :title="item.fileNames.join(', ')">
                    <UIcon :name="fileIcon" class="agent-queue__icon" aria-hidden="true" />
                    {{ item.fileNames.length }}<span class="sr-only"> attached: {{ item.fileNames.join(', ') }}</span>
                </span>
                <template v-if="item.state !== 'sending'">
                    <UButton v-if="item.state !== 'waiting' || sendNow !== undefined" type="button" color="neutral" variant="ghost" size="xs" square class="agent-queue__button" :icon="sendIcon"
                        :disabled="disabled(item.id) || (item.state === 'waiting' ? !sendNow : disableSend)" :aria-label="sendLabel(item)" :title="sendLabel(item)" data-queue-send @click="emit('send', item.id)" />
                    <UButton type="button" color="neutral" variant="ghost" size="xs" square class="agent-queue__button" :icon="editIcon"
                        :disabled="disabled(item.id)" aria-label="Edit queued message" title="Edit" @click="emit('edit', item.id)" />
                    <UButton type="button" color="neutral" variant="ghost" size="xs" square class="agent-queue__button" :icon="removeIcon"
                        :disabled="disabled(item.id)" aria-label="Remove queued message" title="Remove" @click="emit('remove', item.id)" />
                </template>
            </template>
        </li>
    </ul>
</template>

<style scoped>
.agent-queue { container: agent-queue / inline-size; display: flex; max-height: 9rem; flex-direction: column; margin: 0; overflow-y: auto; overscroll-behavior: contain; list-style: none; scrollbar-width: thin; padding: 0.25rem 0.375rem 0.25rem 0.75rem; }
.agent-queue__row { display: flex; flex: none; min-width: 0; align-items: center; color: var(--md-on-surface); font-size: 0.8125rem; }
.agent-queue__icon, .agent-queue__button :deep([data-slot='leadingIcon']) { flex: none; width: 0.875rem; height: 0.875rem; }
.agent-queue__icon, .agent-queue__button { color: var(--md-on-surface-variant); }
.agent-queue__row[data-status='unsure'] > .agent-queue__icon { color: var(--md-warning); }
.agent-queue__button:enabled:is(:hover, :focus-visible, :active) { color: var(--md-on-surface); }
.agent-queue__copy { display: flex; flex: 1; min-width: 0; align-items: center; gap: 0.375rem; margin-inline: 0.375rem; line-height: 1.3; }
.agent-queue__text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.agent-queue__status { flex: none; font-size: 0.75rem; color: var(--md-on-surface-variant); }
.agent-queue__files { display: inline-flex; flex: none; align-items: center; gap: 0.125rem; font-size: 0.75rem; color: var(--md-on-surface-variant); }
.agent-queue__button { flex: none; justify-content: center; width: 2rem; height: 2rem; padding: 0; }
/* An uncertain send still needs both the draft and its warning visible. */
@container agent-queue (width < 26rem) {
    .agent-queue__copy { flex-direction: column; align-items: stretch; gap: 0.125rem; padding-block: 0.25rem; }
    .agent-queue__row[data-status='unsure'] .agent-queue__status { color: var(--md-on-surface); }
}
@media (pointer: coarse) { .agent-queue__button { width: 2.25rem; height: 2.25rem; } }
</style>
