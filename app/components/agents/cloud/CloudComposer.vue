<script setup lang="ts">
/** The message box of a cloud chat. It only ever holds the draft: text and files for one message at a time. */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { clipboardDraft } from '~/components/chat/chat-input/attachment-preview';
import { accept, prepareFile } from '~/composables/agents/cloud/attachments';
import { attachments, MAX_FILES, type CloudAttachment } from '~~/shared/mcp/attachments';
import ComposerWarnings from '~/components/chat/ComposerWarnings.vue';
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
    deliveryLabel?: string;
    boxClass?: unknown;
}>();
const text = defineModel<string>({ required: true });
const emit = defineEmits<{ send: []; about: [] }>();
const settingsIcon = useIcon('chat.model.settings');
const icons = { close: useIcon('ui.close'), attach: useIcon('chat.attach'), file: useIcon('external-agent.file.text'), send: useIcon('chat.send'), busy: useIcon('ui.loading') };
const { settingsButtonProps, attachButtonProps, attachmentRemoveBtnProps, sendButtonProps, mainContainerProps, editorProps } = useChatInputTheme(icons.close);
const field = ref<HTMLTextAreaElement>();
const files = defineModel<CloudAttachment[]>('files', { default: () => [] });
const picker = ref<HTMLInputElement>();
const preparing = ref(false);
const drag = ref(false);
const error = ref('');
const controller = new AbortController();
onBeforeUnmount(() => controller.abort());
const hasMessage = computed(() => !preparing.value && (!!text.value.trim() || !!files.value.length));
const canSend = computed(() => props.ready && !props.sending && hasMessage.value);

function remove(index: number) {
    files.value = files.value.filter((_, i) => i !== index);
    error.value = '';
}

async function add(selected: File[]) {
    if (!selected.length || preparing.value || props.sending) return;
    error.value = '';
    if (selected.length + files.value.length > MAX_FILES) {
        error.value = `Choose up to ${MAX_FILES} files per message.`;
        return;
    }
    preparing.value = true;
    try {
        const batch = [...files.value];
        for (const file of selected) batch.push(await prepareFile(file, controller.signal));
        if (controller.signal.aborted) return;
        if (!attachments.safeParse(batch).success) {
            error.value = 'Send fewer files. Images and downloads share a 512 KB limit.';
            return;
        }
        files.value = batch;
    } catch (cause) {
        error.value = cause instanceof Error && cause.name === 'Error' ? cause.message : 'Couldn’t read this file. Try another one.';
    } finally {
        preparing.value = false;
    }
}
function choose() {
    if (!picker.value) return;
    void add(Array.from(picker.value.files ?? []));
    picker.value.value = '';
}
function paste(event: ClipboardEvent) {
    const selected = clipboardDraft(event, Infinity).items.flatMap(item => item.file ? [item.file] : []);
    if (!selected.length) return;
    event.preventDefault();
    void add(selected);
}
function drop(event: DragEvent) {
    drag.value = false;
    if (!event.dataTransfer?.files.length) return;
    event.preventDefault();
    void add(Array.from(event.dataTransfer.files));
}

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
    if (hasMessage.value) emit('send');
}
defineExpose({ focus: () => field.value?.focus({ preventScroll: true }) });
</script>

<template>
    <ChatComposerShell data-chat-input size="sm" :class="['cloud-composer chat-input-main--agent chat-input-main--multiline', boxClass, mainContainerProps?.class,
        { 'chat-input-main--has-attachments': files.length, 'ring-2 ring-primary': drag }]"
        :data-theme-target="mainContainerProps?.['data-theme-target']" :data-theme-matches="mainContainerProps?.['data-theme-matches']"
        @dragover.prevent="drag = !!$event.dataTransfer?.types.includes('Files')" @dragleave="drag = false" @drop.stop="drop"
        @paste="paste" @click="field?.focus({ preventScroll: true })">
        <ChatComposerLayout>
            <template #editor>
                <div class="chat-input-editor-container w-full overflow-y-auto" :class="editorProps?.class">
                    <textarea ref="field" v-model="text" rows="1" class="cloud-composer__text chat-input-editor" aria-label="Message input"
                        :placeholder="`Message ${name}`" @keydown="onKeydown" @click.stop />
                </div>
            </template>
            <template #tools>
                <div class="chat-input-attachment-btn relative shrink-0">
                    <input ref="picker" type="file" hidden multiple :accept="accept" @click.stop @change="choose" />
                    <UButton v-bind="attachButtonProps" type="button" aria-label="Add attachments" :aria-busy="preparing" :disabled="preparing || sending"
                        @click.stop="picker?.click()">
                        <UIcon :name="preparing ? icons.busy.value : icons.attach.value" class="size-4" :class="{ 'animate-spin': preparing }" />
                    </UButton>
                </div>
                <div class="chat-input-settings-btn relative shrink-0">
                    <UButton v-bind="settingsButtonProps" type="button" :aria-label="`About ${name}`" :title="`About ${name}`"
                        aria-haspopup="dialog" @click.stop="emit('about')">
                        <UIcon :name="settingsIcon" class="size-4" aria-hidden="true" />
                    </UButton>
                </div>
                <div v-if="files.length" class="cloud-compact-files">
                    <button v-for="(file, index) in files" :key="index" type="button" :disabled="preparing"
                        :aria-label="'Remove ' + file.name" :title="file.name" @click.stop="remove(index)">
                        <span class="truncate">{{ file.name }}</span>
                        <UIcon :name="icons.close.value" class="size-4 shrink-0" aria-hidden="true" />
                    </button>
                </div>
            </template>
            <template #send>
                <ComposerWarnings v-if="error || deliveryLabel">
                    <p v-if="error" role="alert" class="text-error">{{ error }}</p>
                    <p v-if="deliveryLabel">{{ deliveryLabel }}</p>
                </ComposerWarnings>
                <UButton v-bind="sendButtonProps" type="button" class="chat-input-send-btn" aria-label="Send message"
                    :disabled="!canSend" :aria-busy="sending" @click.stop="emit('send')">
                    <UIcon :name="(sending ? icons.busy : icons.send).value" class="size-4" :class="{ 'animate-spin': sending }" aria-hidden="true" />
                </UButton>
            </template>
        </ChatComposerLayout>
        <div v-if="files.length" class="chat-input-attachments relative mx-3.5 mb-3.5 grid gap-3">
            <div v-for="(file, index) in files" :key="index" :title="file.name"
                class="chat-input-attachment-image-container relative group aspect-square rounded-lg bg-elevated">
                <img v-if="file.mimeType.startsWith('image/')" :src="'data:' + file.mimeType + ';base64,' + file.data"
                    :alt="file.name" class="chat-input-attachment-image size-full rounded-lg object-cover" />
                <div v-else class="flex h-full flex-col items-center justify-end gap-1 p-2">
                    <UIcon :name="icons.file.value" class="size-5" />
                    <span class="w-full truncate text-xs">{{ file.name }}</span>
                </div>
                <UButton v-bind="attachmentRemoveBtnProps" :aria-label="'Remove ' + file.name" :disabled="preparing"
                    @click.stop="remove(index)" />
            </div>
        </div>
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
.cloud-compact-files { display: none; }
/* The shared composer hides the preview grid with the landscape keyboard open. */
@container app-viewport (height < 140px) {
    .cloud-composer :deep(.chat-input-inner-container > p) { grid-column: 1 / -1; }
    .cloud-compact-files { display: flex; max-width: 40vw; gap: 0.25rem; overflow-x: auto; }
    .cloud-composer .chat-input-bottom-controls .cloud-compact-files button {
        display: flex;
        flex: none;
        align-items: center;
        gap: 0.25rem;
        width: auto !important;
        max-width: 7rem;
        padding-inline: 0.375rem;
        font-size: 0.8125rem;
    }
}
</style>
