<script setup lang="ts">
/** The message box of a cloud chat. It only ever holds the draft: plain text, one message at a time. */
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import ChatComposerLayout from '~/components/chat/ChatComposerLayout.vue';
import ChatComposerShell from '~/components/chat/ChatComposerShell.vue';
import { useChatInputTheme } from '~/composables/chat/useChatInputTheme';
import { useIcon } from '~/composables/useIcon';
import { isMobile } from '~/state/global';
import { policyString } from '~~/shared/config/operator-policy';
import '~/components/chat/ChatInputDropper.css';

const props = defineProps<{
    name: string;
    /** Whether the server would take a message now. Writing always works. */
    ready: boolean;
    sending: boolean;
    boxClass?: unknown;
}>();
const text = defineModel<string>({ required: true });
/** `send` also when it isn't ready, so the pane can say why. */
const emit = defineEmits<{ send: [] }>();

const { sendButtonProps, mainContainerProps, editorProps } = useChatInputTheme(useIcon('ui.close'));
const icons = { send: useIcon('chat.send'), busy: useIcon('ui.loading') };
const field = ref<HTMLTextAreaElement>();
const canSend = computed(() => props.ready && !props.sending && !!text.value.trim());

/** As tall as its text. Its container scrolls. */
async function fit() {
    await nextTick();
    const box = field.value;
    if (!box) return;
    box.style.height = 'auto';
    box.style.height = `${box.scrollHeight}px`;
}
watch(text, fit);
onMounted(fit);

function onKeydown(event: KeyboardEvent) {
    // A phone's Enter is a new line. So is Enter while an accent or a word is still being composed.
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229 || isMobile.value ||
        policyString('workspaceDefaults.composer.desktopEnterBehavior', 'send') === 'newline') return;
    event.preventDefault();
    if (text.value.trim() && !props.sending) emit('send');
}
defineExpose({ focus: () => field.value?.focus({ preventScroll: true }) });
</script>

<template>
    <ChatComposerShell size="sm" :class="['cloud-composer chat-input-main--agent chat-input-main--multiline', boxClass, mainContainerProps?.class]"
        :data-theme-target="mainContainerProps?.['data-theme-target']" :data-theme-matches="mainContainerProps?.['data-theme-matches']"
        @click="field?.focus({ preventScroll: true })">
        <ChatComposerLayout>
            <template #editor>
                <div class="chat-input-editor-container w-full overflow-y-auto" :class="editorProps?.class">
                    <textarea ref="field" v-model="text" rows="1" class="cloud-composer__text chat-input-editor" aria-label="Message input"
                        :placeholder="`Message ${name}`" @keydown="onKeydown" @click.stop />
                </div>
            </template>
            <template #send>
                <UButton v-bind="sendButtonProps" type="button" class="chat-input-send-btn" aria-label="Send message"
                    :disabled="!canSend" :aria-busy="sending" @click.stop="emit('send')">
                    <UIcon :name="(sending ? icons.busy : icons.send).value" class="size-4" :class="{ 'animate-spin': sending }" aria-hidden="true" />
                </UButton>
            </template>
        </ChatComposerLayout>
    </ChatComposerShell>
</template>

<style scoped>
.cloud-composer__text {
    display: block;
    width: 100%;
    min-height: 3rem;
    padding: 0.375rem 0.5rem 0;
    overflow: hidden;
    border: 0;
    outline: none;
    background: transparent;
    color: var(--md-on-surface);
    font: inherit;
    line-height: 1.5;
    resize: none;
}
.cloud-composer__text::placeholder { color: var(--md-on-surface-variant); opacity: 1; }
</style>
