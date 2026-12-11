<template>
    <div class="carbon-chat-shell">
        <ChatInputDropper
            class="carbon-chat-dropper"
            v-bind="attrs"
            :loading="props.loading"
            :container-width="1"
            :thread-id="props.threadId"
            :streaming="props.streaming"
            :pane-id="props.paneId"
            @send="forwardSend"
            @prompt-change="forwardPromptChange"
            @image-add="forwardImageAdd"
            @image-remove="forwardImageRemove"
            @model-change="forwardModelChange"
            @settings-change="forwardSettingsChange"
            @trigger-file-input="emit('trigger-file-input')"
            @pending-prompt-selected="forwardPendingPromptSelected"
            @stop-stream="emit('stop-stream')"
            @resize="forwardResize"
        />
    </div>
</template>

<script setup lang="ts">
import { useAttrs } from 'vue';
import ChatInputDropper from '~/components/chat/ChatInputDropper.vue';
import type {
    ImageSettings,
    LargeTextBlock,
    UploadedImage,
} from '~/components/chat/chat-input/types';
import type { RegisterSendResult } from '~/utils/chat/types';
import type { OpenRouterModelVariant } from '~~/shared/openrouter/model-variants';

defineOptions({ inheritAttrs: false });

type ChatInputSendPayload = {
    text: string;
    images: UploadedImage[];
    attachments: UploadedImage[];
    largeTexts: LargeTextBlock[];
    model: string;
    settings: ImageSettings;
    modelVariant: OpenRouterModelVariant;
    thinkingEnabled: boolean;
    reasoningEffort: string | null;
    registerResult: RegisterSendResult;
};

type ResizePayload = {
    height: number;
};

const props = defineProps<{
    loading?: boolean;
    containerWidth?: number;
    threadId?: string;
    streaming?: boolean;
    paneId?: string;
}>();

const emit = defineEmits<{
    (e: 'send', payload: ChatInputSendPayload): void;
    (e: 'prompt-change', value: string): void;
    (e: 'image-add', image: UploadedImage): void;
    (e: 'image-remove', index: number): void;
    (e: 'model-change', model: string): void;
    (e: 'settings-change', settings: ImageSettings): void;
    (e: 'trigger-file-input'): void;
    (e: 'pending-prompt-selected', promptId: string | null): void;
    (e: 'stop-stream'): void;
    (e: 'resize', payload: ResizePayload): void;
}>();

const attrs = useAttrs();

function forwardSend(payload: ChatInputSendPayload) {
    emit('send', payload);
}

function forwardPromptChange(value: string) {
    emit('prompt-change', value);
}

function forwardImageAdd(image: UploadedImage) {
    emit('image-add', image);
}

function forwardImageRemove(index: number) {
    emit('image-remove', index);
}

function forwardModelChange(model: string) {
    emit('model-change', model);
}

function forwardSettingsChange(settings: ImageSettings) {
    emit('settings-change', settings);
}

function forwardPendingPromptSelected(promptId: string | null) {
    emit('pending-prompt-selected', promptId);
}

function forwardResize(payload: ResizePayload) {
    emit('resize', payload);
}
</script>

<style scoped>
/* ── Shell: centers & constrains the input ── */
.carbon-chat-shell {
    container-type: inline-size;
    width: 100%;
    /* 2x grid: 736px = 46 × 16px columns of the Carbon grid. */
    max-width: 736px;
    margin: 0 auto;
    padding: 0 1rem;
}

/*
 * ── Prompt field ──
 * Carbon text-area anatomy: $field-01 fill, 1px $border-strong bottom rule,
 * square corners, no shadow. Focus is Carbon's 2px inset $focus border.
 */
:deep(.carbon-chat-dropper.chat-input-main) {
    position: relative;
    overflow: visible;
    margin: 0 !important;
    border: 0;
    border-bottom: 1px solid var(--cds-border-strong-01);
    border-radius: 0 !important;
    background: var(--cds-field-01) !important;
    box-shadow: none;
    transition: background-color var(--cds-duration-fast-01) var(--cds-easing-standard-productive);
}

/* Drawn above the flush send button so the $focus border stays whole. */
:deep(.carbon-chat-dropper.chat-input-main)::after {
    content: '';
    position: absolute;
    inset: 0 0 -1px;
    z-index: 2;
    border: 2px solid transparent;
    pointer-events: none;
    transition: border-color var(--cds-duration-fast-01) var(--cds-easing-standard-productive);
}

:deep(.carbon-chat-dropper.chat-input-main:hover:not(:focus-within)) {
    background: var(--cds-field-hover-01) !important;
    box-shadow: none;
}

:deep(.carbon-chat-dropper.chat-input-main:focus-within) {
    box-shadow: none;
}

:deep(.carbon-chat-dropper.chat-input-main:focus-within)::after {
    border-color: var(--cds-focus);
}

/* ── Inner spacing ── */
:deep(.carbon-chat-dropper .chat-input-inner-container) {
    margin: 0 !important;
    padding: 0.75rem 0 !important;
    gap: 0 !important;
}

/* Notices above the editor keep clear of the pill's rounded edge.
   `section` is the interrupted connector read, whose status lives inside it. */
:deep(.carbon-chat-dropper .chat-input-inner-container > :is([role='status'], [role='alert'], section)) {
    padding: 0.25rem 1rem 0.5rem;
}

/* ── Hide model selector & composer actions ── */
:deep(.carbon-chat-dropper .chat-input-composer-actions),
:deep(.carbon-chat-dropper .chat-input-model-select),
:deep(.carbon-chat-dropper .chat-input-bottom-controls-left > span) {
    display: none !important;
}

/* ── Bottom controls: anchor to bottom of pill ── */
:deep(.carbon-chat-dropper .chat-input-bottom-controls) {
    position: absolute !important;
    left: 0;
    right: 0;
    bottom: 0;
    top: auto;
    height: 3rem;
    margin: 0 !important;
    padding: 0 !important;
    flex-wrap: nowrap !important;
    gap: 0 !important;
    pointer-events: none;
}

:deep(.carbon-chat-dropper .chat-input-bottom-controls-left),
:deep(.carbon-chat-dropper .chat-input-bottom-controls-right) {
    position: absolute !important;
    bottom: 0;
    top: 0;
    display: flex;
    align-items: center;
    gap: 0;
    flex: none !important;
    min-width: 0 !important;
    pointer-events: auto;
}

:deep(.carbon-chat-dropper .chat-input-bottom-controls-left) {
    left: 0;
}

:deep(.carbon-chat-dropper .chat-input-bottom-controls-right) {
    right: 0;
}

/* ── Editor area ── */
:deep(.carbon-chat-dropper .chat-input-editor-container) {
    min-height: 1.5rem !important;
    max-height: var(--chat-input-mobile-max-height, min(10rem, 30cqh)) !important;
    /* Two 48px icon buttons + $spacing-03 on the left; the 48px send button + $spacing-05 on the right. */
    padding: 0 4rem 0 6.5rem !important;
    background: transparent;
    overflow-y: auto;
    scrollbar-width: thin;
    scrollbar-color: var(--cds-border-strong-01) transparent;
}

:deep(.carbon-chat-dropper.chat-input-main--has-attachments .chat-input-editor-container) {
    max-height: var(--chat-input-mobile-max-height, min(10rem, 20cqh)) !important;
}

@container chat-pane (height <= 500px) {
    :deep(.carbon-chat-dropper.chat-input-main--has-attachments .chat-input-editor-container) {
        max-height: var(--chat-input-mobile-max-height, 12cqh) !important;
    }
}

:deep(.carbon-chat-dropper .chat-input-editor) {
    min-height: 1.5rem !important;
    display: flex;
    align-items: center;
    padding: 0;
}

:deep(.carbon-chat-dropper .ProseMirror) {
    width: 100%;
    padding: 0;
    /* body-02 */
    font-size: 1rem;
    line-height: 1.5;
    color: var(--cds-text-primary);
    font-weight: 400;
    letter-spacing: 0;
}

:deep(.carbon-chat-dropper .ProseMirror p) {
    margin: 0;
    width: 100%;
}

:deep(.carbon-chat-dropper .ProseMirror p.is-editor-empty:first-child::before) {
    font-weight: 400;
    font: inherit;
    letter-spacing: inherit;
    color: var(--cds-text-placeholder);
    /*
     * Keep the placeholder in the same inline formatting context as the
     * contenteditable caret. An absolutely positioned pseudo-element gets a
     * different baseline in iOS WebKit, which makes the caret look too high.
     */
    position: static;
    float: left;
    /* Keep a paintable line for ellipsis without adding a second line box. */
    height: auto;
    margin-block-end: -1lh;
    max-inline-size: 100%;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    inset: auto;
    margin-inline-start: -2px;
}

/* ── Action buttons (attach / settings) ── */
:deep(.carbon-chat-dropper .chat-input-attachment-btn button),
:deep(.carbon-chat-dropper .chat-input-settings-btn button) {
    /* Carbon ghost icon button, lg (48px), flush with the field edge. */
    min-height: 3rem;
    height: 3rem;
    width: 3rem;
    padding: 0;
    border: 0;
    border-radius: 0 !important;
    background: transparent !important;
    box-shadow: none !important;
    color: var(--cds-icon-primary) !important;
    scale: none;
    transition-property: background-color, color;
    transition-duration: var(--cds-duration-fast-02);
    transition-timing-function: var(--cds-easing-standard-productive);
}

:deep(.carbon-chat-dropper .chat-input-attachment-btn button:hover),
:deep(.carbon-chat-dropper .chat-input-settings-btn button:hover) {
    background: var(--cds-background-hover) !important;
}

:deep(.carbon-chat-dropper .chat-input-attachment-btn button:active),
:deep(.carbon-chat-dropper .chat-input-settings-btn button:active) {
    background: var(--cds-background-active) !important;
}

:deep(.carbon-chat-dropper .chat-input-attachment-btn .w-4),
:deep(.carbon-chat-dropper .chat-input-settings-btn .w-4) {
    width: 1rem;
    height: 1rem;
}

/* ── Send / Stop button ── */
:deep(.carbon-chat-dropper .chat-input-send-btn),
:deep(.carbon-chat-dropper .chat-input-stop-btn) {
    /* Carbon primary icon button, lg: a 48px square flush with the field's corner. */
    flex: 0 0 3rem;
    min-width: 3rem;
    min-height: 3rem;
    width: 3rem;
    height: 3rem;
    aspect-ratio: 1 / 1;
    padding: 0 !important;
    border: 0;
    border-radius: 0 !important;
    background: var(--cds-button-primary) !important;
    color: var(--cds-icon-on-color) !important;
    box-shadow: none;
    scale: none;
    transition-property: background-color, box-shadow, color;
    transition-duration: var(--cds-duration-fast-02);
    transition-timing-function: var(--cds-easing-standard-productive);
}

:deep(.carbon-chat-dropper .chat-input-send-btn:hover:not(:disabled)) {
    background: var(--cds-button-primary-hover) !important;
}

:deep(.carbon-chat-dropper .chat-input-send-btn:active:not(:disabled)) {
    background: var(--cds-button-primary-active) !important;
}

:deep(.carbon-chat-dropper .chat-input-stop-btn:hover) {
    background: var(--cds-button-danger-hover) !important;
}

:deep(.carbon-chat-dropper .chat-input-stop-btn:active) {
    background: var(--cds-button-danger-active) !important;
}

:deep(.carbon-chat-dropper .chat-input-send-btn:focus-visible),
:deep(.carbon-chat-dropper .chat-input-stop-btn:focus-visible) {
    outline: none !important;
    box-shadow:
        inset 0 0 0 2px var(--cds-focus),
        inset 0 0 0 3px var(--cds-focus-inset) !important;
}

/* Carbon disabled button: $button-disabled fill, $text-on-color-disabled icon. */
:deep(.carbon-chat-dropper .chat-input-send-btn:disabled) {
    background: var(--cds-button-disabled) !important;
    color: var(--cds-text-on-color-disabled) !important;
    opacity: 1 !important;
    box-shadow: none;
    cursor: not-allowed;
}

:deep(.carbon-chat-dropper .chat-input-send-btn .w-4),
:deep(.carbon-chat-dropper .chat-input-stop-btn .w-4) {
    width: 1rem;
    height: 1rem;
}

:deep(.carbon-chat-dropper .chat-input-stop-btn) {
    background: var(--cds-button-danger-primary) !important;
}

/* ── Attachments grid: above input like ChatGPT ── */
:deep(.carbon-chat-dropper .chat-input-attachments) {
    order: -1;
    position: relative;
    z-index: 1;
    margin: 1rem 1rem 0;
    padding: 0;
    gap: 0.5rem;
}

/* ── Responsive ── */
@media (width < 768px), (pointer: coarse) {
    .carbon-chat-shell {
        padding: 0;
    }

    :deep(.carbon-chat-dropper .chat-input-editor),
    :deep(.carbon-chat-dropper .ProseMirror) {
        font-size: 1rem;
    }

    /*
     * iOS WebKit paints the contenteditable caret at the full inherited line
     * height. The site-wide 1.45 input line-height produces a 23.2px caret
     * beside a 16px placeholder, so constrain this compact composer to 20px.
     */
    :deep(.carbon-chat-dropper .ProseMirror),
    :deep(.carbon-chat-dropper .ProseMirror p) {
        line-height: 1.25 !important;
    }

    /*
     * iOS WebKit initially paints an empty contenteditable caret against the
     * editor root, then moves it onto the paragraph after the first edit
     * (including Backspace). That is why the caret fixes itself only after a
     * key press. Avoid that unstable native empty state: hide its caret and
     * draw one against the same paragraph line box as the placeholder.
     * ProseMirror removes `is-editor-empty` as soon as content exists, so the
     * native caret resumes automatically while typing.
     */
    :deep(
        .carbon-chat-dropper
            .ProseMirror:focus:has(p.is-editor-empty:first-child)
    ) {
        caret-color: transparent;
    }

    :deep(
        .carbon-chat-dropper
            .ProseMirror:focus
            p.is-editor-empty:first-child::after
    ) {
        content: '';
        position: absolute;
        inset-inline-start: -2px;
        inset-block-start: 50%;
        width: 2px;
        height: 1rem;
        border-radius: 0;
        background: var(--cds-focus);
        transform: translateY(-50%);
        pointer-events: none;
        animation: carbon-mobile-caret-blink 1.05s steps(1, end) infinite;
    }

    /* The container's padding (below) supplies the rest of the 2.25rem single-line
       height, so a multiline draft keeps the same air above and below its text. */
    :deep(.carbon-chat-dropper .chat-input-editor) {
        min-height: 1.5rem !important;
    }

    /* Buttons own their touch targets; wrappers must not add width. */
    :deep(.carbon-chat-dropper .chat-input-attachment-btn),
    :deep(.carbon-chat-dropper .chat-input-settings-btn),
    :deep(.carbon-chat-dropper .chat-input-bottom-controls-right) {
        min-width: 0;
    }

    :deep(.carbon-chat-dropper .chat-input-editor-container) {
        min-height: 1.5rem !important;
        padding: 0 3.5rem 0 6.5rem !important;
    }

    /* Single-line field is 48px; controls fill it so icons center vertically. */
    :deep(.carbon-chat-dropper .chat-input-bottom-controls) {
        height: 3rem;
    }

    :deep(.carbon-chat-dropper .chat-input-inner-container) {
        padding: 0.75rem 0 !important;
    }

    :deep(.carbon-chat-dropper .chat-input-bottom-controls-left) {
        left: 0;
        gap: 0;
    }

    :deep(.carbon-chat-dropper .chat-input-bottom-controls-right) {
        right: 0;
    }

    :deep(.carbon-chat-dropper .chat-input-attachments) {
        margin: 0.5rem 0.5rem 0;
    }

    :deep(.carbon-chat-dropper.chat-input-main .chat-input-bottom-controls-left .chat-input-attachment-btn > button),
    :deep(.carbon-chat-dropper.chat-input-main .chat-input-bottom-controls-left .chat-input-settings-btn button) {
        position: relative;
        min-width: 48px !important;
        min-height: 48px !important;
        width: 48px !important;
        height: 48px !important;
        padding: 0 !important;
    }

    :deep(.carbon-chat-dropper.chat-input-main .chat-input-bottom-controls-left .chat-input-attachment-btn > button::before),
    :deep(.carbon-chat-dropper.chat-input-main .chat-input-bottom-controls-left .chat-input-settings-btn button::before) {
        content: '';
        position: absolute;
        inset: 0;
        width: auto;
        height: auto;
        transform: none;
    }

    :deep(.carbon-chat-dropper.chat-input-main .chat-input-bottom-controls-right .chat-input-send-btn),
    :deep(.carbon-chat-dropper.chat-input-main .chat-input-bottom-controls-right .chat-input-stop-btn) {
        position: relative;
        flex-basis: 48px;
        min-width: 48px !important;
        min-height: 48px !important;
        width: 48px !important;
        height: 48px !important;
        padding: 0 !important;
    }

    /* Edge control: extend the 32px circle to a 44px touch target. */
    :deep(.carbon-chat-dropper.chat-input-main .chat-input-bottom-controls-right .chat-input-send-btn::before),
    :deep(.carbon-chat-dropper.chat-input-main .chat-input-bottom-controls-right .chat-input-stop-btn::before) {
        content: '';
        position: absolute;
        inset: 0;
        width: auto;
        height: auto;
        transform: none;
    }

    :deep(.carbon-chat-dropper .chat-input-attachment-btn .iconify),
    :deep(.carbon-chat-dropper .chat-input-settings-btn .iconify),
    :deep(.carbon-chat-dropper .chat-input-send-btn .iconify),
    :deep(.carbon-chat-dropper .chat-input-stop-btn .iconify) {
        width: 1.25rem !important;
        height: 1.25rem !important;
        min-width: 1.25rem;
        min-height: 1.25rem;
    }

}

/* Keep narrow desktop split panes usable without changing the mobile field. */
@media (min-width: 768px) {
    @container (max-width: 480px) {
        :deep(.carbon-chat-dropper .chat-input-inner-container) {
            padding: 0.75rem 0 0 !important;
            gap: 0.5rem !important;
        }

        :deep(.carbon-chat-dropper .chat-input-editor-container) {
            padding: 0 1rem !important;
        }

        :deep(.carbon-chat-dropper .chat-input-bottom-controls) {
            position: static !important;
            height: auto;
            min-height: 48px;
            pointer-events: auto;
        }

        :deep(.carbon-chat-dropper .chat-input-bottom-controls-left),
        :deep(.carbon-chat-dropper .chat-input-bottom-controls-right) {
            position: static !important;
        }

        :deep(.carbon-chat-dropper .chat-input-bottom-controls-left) {
            flex: 1 !important;
        }
    }
}

:deep(.carbon-chat-dropper.chat-input-main--has-compat .chat-input-editor-container) {
    padding-right: 6rem !important;
}

/* A multiline draft takes the pill's full width; the controls move to a row
   below it instead of narrowing every line between the icons. */
@media (width < 768px), (pointer: coarse) {
    :deep(.carbon-chat-dropper.chat-input-main--multiline .chat-input-inner-container) {
        padding: 0.75rem 0 0 !important;
    }

    :deep(.carbon-chat-dropper.chat-input-main--multiline .chat-input-editor-container) {
        padding: 0 1rem 0.25rem !important;
    }

    :deep(.carbon-chat-dropper.chat-input-main--multiline .chat-input-bottom-controls) {
        position: static !important;
        height: 3rem;
        pointer-events: auto;
    }

    :deep(.carbon-chat-dropper.chat-input-main--multiline .chat-input-bottom-controls-left),
    :deep(.carbon-chat-dropper.chat-input-main--multiline .chat-input-bottom-controls-right) {
        position: static !important;
    }

    :deep(.carbon-chat-dropper.chat-input-main--multiline .chat-input-bottom-controls-left) {
        flex: 1 !important;
    }
}

@keyframes carbon-mobile-caret-blink {
    0%,
    45% {
        opacity: 1;
    }

    50%,
    100% {
        opacity: 0;
    }
}
/* The labeled selection action occupies more space than the send arrow. */
:deep(.carbon-chat-dropper.chat-input-main--has-quote:not(.chat-input-main--multiline) .chat-input-editor-container) {
    padding-inline-end: 6rem !important;
}
</style>
