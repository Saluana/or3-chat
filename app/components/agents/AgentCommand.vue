<script setup lang="ts">
/** One command for the owner to run themselves. */
import { onBeforeUnmount, ref, watch } from 'vue';
import { useIcon } from '~/composables/useIcon';

const props = defineProps<{ command: string }>();
const copyIcon = useIcon('ui.copy');
const doneIcon = useIcon('ui.check');
const feedback = ref<'copied' | 'failed'>();
let timer: ReturnType<typeof setTimeout> | undefined;
function clearFeedback() {
    clearTimeout(timer);
    feedback.value = undefined;
}
watch(() => props.command, clearFeedback);
onBeforeUnmount(() => clearTimeout(timer));

async function copy() {
    const command = props.command;
    clearFeedback();
    try {
        await navigator.clipboard.writeText(command);
    } catch {
        if (command === props.command) feedback.value = 'failed';
        return;
    }
    if (command !== props.command) return;
    feedback.value = 'copied';
    timer = setTimeout(clearFeedback, 2000);
}
</script>

<template>
    <div class="agent-command">
        <code class="agent-command__text" tabindex="0">{{ command }}</code>
        <UButton type="button" color="neutral" variant="ghost" size="xs" square
            :icon="feedback === 'copied' ? doneIcon : copyIcon" aria-label="Copy command" title="Copy command" @click.stop="copy" />
        <span role="status" :class="feedback === 'failed' ? 'w-full pb-1 text-xs text-(--md-on-surface-variant)' : 'sr-only'">
            {{ feedback === 'failed' ? 'Couldn’t copy. Select the command and copy it manually.' : feedback === 'copied' ? 'Copied' : '' }}
        </span>
    </div>
</template>

<style scoped>
.agent-command { display: flex; flex-wrap: wrap; min-width: 0; align-items: center; gap: 0.25rem; padding: 0.125rem 0.25rem 0.125rem 0.5rem; border-radius: var(--md-border-radius-small); background: var(--md-surface-container-high); color: var(--md-on-surface); }
.agent-command__text { flex: 1; min-width: 0; overflow-x: auto; overscroll-behavior-x: contain; padding-block: 0.25rem; font-size: 0.75rem; white-space: nowrap; user-select: all; }
</style>
