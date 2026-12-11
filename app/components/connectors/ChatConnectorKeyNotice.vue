<script setup lang="ts">
import { computed } from 'vue';
import { useChatConnectorsRead } from '~/composables/connectors/connector-bridge';
import { useIcon } from '~/composables/useIcon';

/** Before sending, names this chat's connectors that lost their key on reload.
 * Key entry and turning a connector off both live on its picker row, which the button opens.
 * Uses role="status" like the composer's other pre-send notices, which themes pad. */
const props = defineProps<{ threadId?: string; draftId?: string }>();
const emit = defineEmits<{ open: [id: string] }>();

const chat = useChatConnectorsRead({ threadId: () => props.threadId, draftId: () => props.draftId });
const keyIcon = useIcon('connectors.key');
const missing = computed(() => chat.ready.value ? chat.missingKeys.value : []);
</script>

<template>
    <div v-if="missing.length" role="status" class="grid gap-2">
        <div v-for="entry in missing" :key="entry.id" class="chat-composer-notice !flex items-center gap-2.5">
            <UIcon :name="keyIcon" class="size-4 shrink-0 text-(--md-on-surface-variant)" aria-hidden="true" />
            <p class="min-w-0 flex-1 text-(--md-on-surface)">{{ entry.message }}</p>
            <UButton
                size="xs"
                variant="outline"
                color="neutral"
                label="Enter key"
                :aria-label="`Enter key for ${entry.name}`"
                @click.stop="emit('open', entry.id)"
            />
        </div>
    </div>
</template>
