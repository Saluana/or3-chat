<script setup lang="ts">
/**
 * While locked, the message box is the unlock button. The real box stays underneath, unseen and out of
 * reach, so its draft, cursor and size are exactly as they were when it comes back.
 */
import { computed, ref } from 'vue';
import { useIcon } from '~/composables/useIcon';
import { useChatInputTheme } from '~/composables/chat/useChatInputTheme';
import { useLinkedPrompt } from './useLinkedPrompt';
import { useLinkedDevice } from '~/composables/agents/linked/useLinkedDevice';
import ChatComposerShell from '~/components/chat/ChatComposerShell.vue';
import LinkedUnlock from './LinkedUnlock.vue';

const props = defineProps<{
    /** The classes the theme and the pane put on the message box. */
    shellClass?: string;
    boxClass?: unknown;
    /** An agent is replying and can be stopped. */
    stoppable?: boolean;
}>();
const emit = defineEmits<{ stop: [] }>();
const device = useLinkedDevice();
const covered = computed(() => !!device?.covered);
if (device) useLinkedPrompt(() => covered.value && !device.problem);
const under = ref<HTMLElement>();
const iconStop = useIcon('chat.stop');
const { stopButtonProps } = useChatInputTheme(useIcon('ui.close'));

/** Straight back to typing, with the cursor where it was. */
function backToTyping() {
    const box = under.value;
    if (!box) return;
    // Now rather than after the next render, while the keyboard is still up.
    box.removeAttribute('inert');
    box.classList.remove('linked-lock__under--covered');
    const field = box.querySelector<HTMLElement & { editor?: { commands: { focus(): void } } }>('.tiptap.ProseMirror');
    if (field?.editor) field.editor.commands.focus();
    else field?.focus({ preventScroll: true });
}
</script>

<template>
    <slot v-if="!device" />
    <div v-else class="linked-lock">
        <div ref="under" class="linked-lock__under" :class="{ 'linked-lock__under--covered': covered }" :inert="covered || undefined">
            <slot />
        </div>
        <div v-if="covered" class="linked-lock__over" :class="props.shellClass">
            <ChatComposerShell :class="['linked-lock__box', props.boxClass]">
                <LinkedUnlock title="Unlock to send" @unlocked="backToTyping" />
                <!-- Only sending is locked. Stopping never is. -->
                <UButton v-if="stoppable" v-bind="stopButtonProps" type="button" class="linked-lock__stop"
                    aria-label="Stop generation" @click="emit('stop')">
                    <UIcon :name="iconStop" class="w-4 h-4" />
                </UButton>
            </ChatComposerShell>
        </div>
    </div>
</template>

<style scoped>
/* One cell for both, so the box keeps its height and nothing above it moves. */
.linked-lock { display: grid; grid-template-columns: minmax(0, 1fr); width: 100%; min-width: 0; }
.linked-lock__under, .linked-lock__over { grid-area: 1 / 1; min-width: 0; }
.linked-lock__under { align-self: end; }
.linked-lock__under--covered { visibility: hidden; }
.linked-lock__over { display: flex; }
.linked-lock__box {
    display: flex;
    flex-direction: row;
    align-items: center;
    justify-content: center;
    gap: 0.75rem;
    padding: 0.5rem 0.875rem;
    cursor: default;
}
.linked-lock__stop { flex: none; align-self: flex-end; width: calc(44px / var(--app-ui-zoom, 1)); height: calc(44px / var(--app-ui-zoom, 1)); }
</style>
