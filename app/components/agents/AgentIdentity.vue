<script setup lang="ts">
/** An agent's picture, name and latest words, the same wherever agents are listed. */
import type { BirdPreference } from '~~/shared/agents/types';
import AgentAvatar, { type AgentMood } from './AgentAvatar.vue';

defineProps<{
    agentKey: string;
    avatar?: string;
    bird?: BirdPreference;
    sleeping?: boolean;
    mood?: AgentMood;
    hideHarness?: boolean;
    /** Empty keeps the line's space while it loads. Leave it out for no line. */
    preview?: string;
    previewTitle?: string;
}>();
</script>

<template>
    <span class="agent-identity">
        <AgentAvatar :agent-key="agentKey" :avatar="avatar" :bird="bird" :sleeping="sleeping" :mood="mood" :hide-harness="hideHarness" />
        <span class="flex min-w-0 flex-1 flex-col gap-0.5">
            <span class="agent-identity__name truncate"><slot /></span>
            <span v-if="preview !== undefined" class="agent-identity__preview truncate" :title="previewTitle">{{ preview || '\u00a0' }}</span>
        </span>
    </span>
</template>

<style scoped>
.agent-identity { display: flex; min-width: 0; flex: 1; align-items: center; gap: 10px; text-align: start; white-space: nowrap; }
.agent-identity__name { font-size: 15px; font-weight: 500; line-height: 20px; color: var(--md-on-surface); }
.agent-identity__preview { font-size: 13px; font-weight: 400; line-height: 18px; color: var(--md-on-surface-variant); }
</style>
