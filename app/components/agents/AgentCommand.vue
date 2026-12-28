<script setup lang="ts">
/** One command for the owner to run themselves. */
import { onBeforeUnmount, ref, watch } from 'vue';
import { useIcon } from '~/composables/useIcon';

const props = defineProps<{ command: string }>();
const copyIcon = useIcon('ui.copy');
const doneIcon = useIcon('ui.check');
const copied = ref(false);
const failed = ref(false);
let timer: ReturnType<typeof setTimeout> | undefined;
let attempt = 0;
function resetFeedback() {
    attempt++;
    clearTimeout(timer);
    copied.value = false;
    failed.value = false;
}
watch(() => props.command, resetFeedback);
onBeforeUnmount(resetFeedback);

async function copy() {
    resetFeedback();
    const current = attempt;
    try {
        await navigator.clipboard.writeText(props.command);
    } catch {
        if (current === attempt) failed.value = true;
        return;
    }
    if (current !== attempt) return;
    copied.value = true;
    timer = setTimeout(() => { copied.value = false; }, 2000);
}
</script>

<template>
    <div class="agent-command">
        <code class="agent-command__text" tabindex="0">{{ command }}</code>
        <UButton type="button" color="neutral" variant="ghost" size="xs" square
            :icon="copied ? doneIcon : copyIcon" aria-label="Copy command" title="Copy command" @click.stop="copy" />
        <span :class="failed ? 'agent-command__error' : 'sr-only'" role="status">
            {{ failed ? 'Couldn’t copy. Select the command and copy it manually.' : copied ? 'Copied' : '' }}
        </span>
    </div>
</template>

<style scoped>
.agent-command { display: flex; flex-wrap: wrap; min-width: 0; align-items: center; gap: 0.25rem; padding: 0.125rem 0.25rem 0.125rem 0.5rem; border-radius: var(--md-border-radius-small); background: var(--md-surface-container-high); color: var(--md-on-surface); }
.agent-command__text { flex: 1; min-width: 0; overflow-x: auto; overscroll-behavior-x: contain; padding-block: 0.25rem; font-size: 0.75rem; white-space: nowrap; user-select: all; }
.agent-command__error { flex-basis: 100%; font-size: 0.8125rem; color: var(--md-error); }
</style>
