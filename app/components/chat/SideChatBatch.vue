<script setup lang="ts">
import { computed } from 'vue';
import { useIcon } from '~/composables/useIcon';
import ToolCallIndicator from './ToolCallIndicator.vue';
import type { ToolCallInfo } from '~/utils/chat/uiMessages';
import { duration, outcomeLabel, type ChildOutcome } from '~/utils/chat/delegation-display';

const props = defineProps<{
    call: ToolCallInfo;
    isMobile: boolean;
    now: number;
    started?: number;
    items: Array<{ index: number; threadId?: string; available: boolean; restricted?: boolean;
        canRetry?: boolean; task?: string; modelName: string; outcome: ChildOutcome; executionUncertain?: boolean }>;
}>();
const emit = defineEmits<{ resize: []; open: [threadId?: string]; retry: [index: number] }>();
const loaderIcon = useIcon('chat.tool.loader');
const batchHeader = computed(() => {
    const items = props.items;
    const count = items.length;
    const done = items.filter(child => child.outcome === 'complete').length;
    const running = items.some(child => ['working', 'waiting', 'saving'].includes(child.outcome));
    const complete = done === count;
    const noun = count === 1 ? 'side chat' : 'side chats';
    const started = props.started;
    const time = running && started && !props.call.completedAt ? ' · ' + duration(props.now - started) : '';
    const label = complete ? count + ' ' + noun + ' completed'
        : running && !done ? 'Running ' + count + ' ' + noun
        : done + ' of ' + count + ' ' + noun + ' completed';
    return { label: label + time, running, expanded: !complete,
        icon: complete ? 'i-lucide-check' : 'i-lucide-circle-alert' };
});
</script>
<template>
    <ToolCallIndicator :tool-calls="[call]" :activity="batchHeader" @resize="emit('resize')">
        <div v-for="child in items" :key="child.index" class="flex min-w-0 items-center gap-2 text-xs">
            <component :is="child.available ? 'button' : 'div'" :type="child.available ? 'button' : undefined"
                :aria-label="child.available ? `Open ${child.task || child.modelName} chat in a new ${isMobile ? 'tab' : 'pane'} · ${child.modelName} · ${outcomeLabel(child.outcome, child.executionUncertain)}` : undefined"
                class="flex min-w-0 flex-1 items-start gap-2 rounded-sm text-left leading-5"
                :class="child.available && 'cursor-pointer hover:underline focus-visible:outline-2 max-md:min-h-11'"
                @click="emit('open', child.threadId)">
                <UIcon v-if="child.outcome === 'working' || child.outcome === 'saving'" :name="loaderIcon" class="mt-0.5 size-3.5 shrink-0 animate-spin motion-reduce:animate-none" />
                <UIcon v-else :name="child.outcome === 'complete' ? 'i-lucide-check' : child.outcome === 'waiting' ? 'i-lucide-clock' : 'i-lucide-circle-alert'"
                    class="mt-0.5 size-3.5 shrink-0" :class="child.outcome === 'failed' && 'text-[var(--md-error)]'" />
                <span class="min-w-0">
                    <span v-if="child.task" class="block truncate font-medium text-[var(--md-on-surface)]" :title="child.task">{{ child.task }}</span>
                    <span class="block [overflow-wrap:anywhere] text-[var(--md-on-surface-variant)]">{{ child.modelName }} · {{ child.restricted ? 'Model unavailable in this workspace' : outcomeLabel(child.outcome, child.executionUncertain) }}</span>
                </span>
            </component>
            <button v-if="child.canRetry" type="button" class="inline-flex shrink-0 items-center gap-1 rounded-sm py-1 text-[var(--md-on-surface)] hover:underline max-md:min-h-11"
                :aria-label="`Retry ${child.task || child.modelName}`" title="Retry in the side chat. The original parent reply stays unchanged." @click="emit('retry', child.index)">
                <UIcon name="i-lucide-rotate-ccw" class="size-3.5" />Retry
            </button>
        </div>
    </ToolCallIndicator>
</template>
