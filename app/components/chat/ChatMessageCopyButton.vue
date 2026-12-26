<script lang="ts">
async function copyToClipboard(text: string): Promise<void> {
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
            return;
        }
    } catch {
        // WebViews and insecure contexts may require the selection-based API.
    }
    const focused = document.activeElement;
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.readOnly = true;
    textarea.style.cssText = 'position:fixed;inset:0;opacity:0;pointer-events:none;';
    document.body.append(textarea);
    try {
        textarea.focus({ preventScroll: true });
        textarea.select();
        if (!document.execCommand('copy')) throw new Error('Clipboard unavailable');
    } finally {
        textarea.remove();
        if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
    }
}
</script>

<script setup lang="ts">
import { inject, onBeforeUnmount, ref } from 'vue';
import { useToast } from '#imports';
import { chatMessageViewKey, useChatMessageSharedTheme } from '~/composables/chat/useChatMessageSharedTheme';

const props = defineProps<{ text: string }>();
const { baseCopyButtonProps, copiedButtonProps } = useChatMessageSharedTheme();
const view = inject(chatMessageViewKey, undefined);
const actionIconClasses = view?.actionIconClasses;
const toast = view?.toast ?? useToast();

// Keep both feedback updates local to this control, outside the message renderer.
const copied = ref(false);
let timer: ReturnType<typeof setTimeout> | undefined;
onBeforeUnmount(() => clearTimeout(timer));

async function copyMessage() {
    try {
        await copyToClipboard(props.text);
        copied.value = true;
        clearTimeout(timer);
        timer = setTimeout(() => { copied.value = false; }, 1500);
    } catch {
        toast.add({
            title: 'Copy failed',
            description: 'Could not copy message to clipboard.',
            color: 'error',
            duration: 2000,
        });
    }
}
</script>

<template>
    <button
        v-bind="baseCopyButtonProps.attrs"
        title="Copy"
        aria-label="Copy message"
        class="cm-copy"
        :data-copied="copied || undefined"
        @mousedown.left.prevent
        @click.stop="copyMessage"
    >
        <span class="copy-glyphs" aria-hidden="true">
            <template v-for="(icon, index) in [baseCopyButtonProps.icon, copiedButtonProps.icon]" :key="index">
                <span v-if="actionIconClasses?.has(icon)" :class="[actionIconClasses.get(icon), baseCopyButtonProps.iconClass]" />
                <UIcon v-else :name="icon" :class="baseCopyButtonProps.iconClass" />
            </template>
        </span>
        <span class="sr-only" role="status">{{ copied ? 'Copied' : '' }}</span>
    </button>
</template>

<style scoped>
/* Keep the press and both glyphs in one fixed footprint in the scroll layer. */
.cm-copy:active { scale: none; }
.copy-glyphs { display: grid; contain: paint; }
.copy-glyphs > * { grid-area: 1 / 1; }
.cm-copy[data-copied] .copy-glyphs > :first-child,
.cm-copy:not([data-copied]) .copy-glyphs > :last-child { visibility: hidden; }
</style>
