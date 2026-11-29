<script setup lang="ts">
import { computed } from 'vue';
import { useChatConnectors } from '~/composables/connectors/useConnectors';

/** Before sending, names this chat's connectors that lost their key on reload.
 * Key entry and turning a connector off both live on its picker row, which the button opens.
 * Uses role="status" like the composer's other pre-send notices, which themes pad. */
const props = defineProps<{ threadId?: string; draftId?: string }>();
const emit = defineEmits<{ open: [id: string] }>();

const chat = useChatConnectors({ threadId: () => props.threadId, draftId: () => props.draftId });
const missing = computed(() => chat.ready.value ? chat.missingKeys.value : []);
</script>

<template>
    <div v-if="missing.length" role="status" class="space-y-2 text-xs">
        <div v-for="entry in missing" :key="entry.id" class="flex flex-wrap items-center gap-x-3 gap-y-1">
            <p>{{ entry.message }}</p>
            <UButton
                size="xs"
                variant="soft"
                color="neutral"
                label="Enter key"
                :aria-label="`Enter key for ${entry.name}`"
                @click.stop="emit('open', entry.id)"
            />
        </div>
    </div>
</template>
