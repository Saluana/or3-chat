<script lang="ts">
import type { InjectionKey } from 'vue';

// Local rows are shared with the standalone Mac Agents page, which keeps its birds.
export const inAddAgent: InjectionKey<boolean> = Symbol('in-add-agent');
</script>

<script setup lang="ts">
import museLogo from '~/assets/agent-muse.svg?inline';

defineProps<{ provider: string }>();
</script>

<template>
    <span class="provider-logo" :data-provider-logo="provider" aria-hidden="true">
        <UIcon v-if="provider === 'chatgpt'" name="i-simple-icons-openai" class="mark" />
        <!-- Product marks from muse.ai/images/favicon/app-squiggle.svg and docs.grok.com/grok-bot. -->
        <img v-else-if="provider === 'muse'" class="mark muse" :src="museLogo" alt="" draggable="false" />
        <svg v-else-if="provider === 'grok'" class="mark grok-bot" viewBox="4 4 92 92" fill="currentColor" fill-rule="evenodd">
            <path d="M50 4a46 46 0 1 0 0 92 46 46 0 1 0 0-92m13.6 39.6.5-1.1.2-1.4v-.8l-.1-.6-.4-1.4-1.2-2.1-3-4.5-2.6-3.8-1.6-2-.7-.7-1.2-.7-1.1-.4-1.4-.2h-1.2l-1.4.4-.9.4-1 .8-.5.4-.5.7-.5 1.3-.2 1.3.2 1 .1.5.5 1 4.2 5.9 3.9 5.9.6.8 1.1 1 1.1.5 1.3.4 1.2.1 1.5-.3 1.2-.5 1.1-.9Zm17.3-8 .8.1h.7l.6-.2.5-.4.3-.3.4-.7.2-.7.1-.8-.2-1.4-.5-1.6-1.6-2.9-1.4-2.4-1.9-2.7-2.1-2.6-1.5-1.7-1.1-.9-1-.6-.9-.5-.8-.3-.9-.3-.7-.1-.8.1-.7.1-.5.3-.3.2-.3.5-.2.4v.6l.2 1.2.7 1.3 2.9 3.5 1.9 2.7 1.8 2.8 2 3.6.8 1.2.7.7.9.8.8.5Z" />
        </svg>
        <span v-else-if="provider === 'codex' || provider === 'hermes' || provider === 'openclaw'" class="mark local" />
        <UIcon v-else name="i-lucide-bot" class="mark" />
    </span>
</template>

<style scoped>
.provider-logo { display: grid; place-items: center; flex: none; width: 40px; height: 40px; color: var(--md-on-surface); }
.mark { width: 80%; height: 80%; }
.muse { width: 90%; height: 90%; }
:root:is(.dark, .dark-high-contrast, .dark-medium-contrast) .muse { filter: brightness(1.3); }
.grok-bot { width: 75%; height: 75%; }
/* The shared sheet has Codex, Hermes and OpenClaw in that order. */
[data-provider-logo="openclaw"] .local { background: url(/agent-harnesses/badges.svg) right center / 300% 100% no-repeat; }
[data-provider-logo="hermes"] .local, [data-provider-logo="codex"] .local {
    background: currentColor;
    mask: url(/agent-harnesses/badges.svg) center / 300% 100% no-repeat;
}
[data-provider-logo="codex"] .local {
    background: light-dark(#3941ff, #818aff);
    mask-position: left center;
}
</style>
