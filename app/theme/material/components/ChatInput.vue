<template>
    <div class="m3-chat-shell">
        <ChatInputDropper
            class="m3-chat-dropper"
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
.m3-chat-shell {
    container-type: inline-size;
    width: 100%;
    max-width: 720px;
    margin: 0 auto;
    padding: 0 1rem;
}

/*
 * ── Container: M3 search bar anatomy ──
 * surface-container-high, extra-large (28dp) corners, no outline, level 0.
 * Hover adds the 8% on-surface state layer; focus raises it to level 1 and
 * draws a 2dp primary active indicator along the bottom edge.
 */
:deep(.m3-chat-dropper.chat-input-main) {
    position: relative;
    overflow: visible;
    margin: 0 !important;
    border: 0 !important;
    border-radius: var(--md-sys-shape-corner-extra-large, 28px) !important;
    background: var(--md-sys-color-surface-container-high) !important;
    box-shadow: none !important;
    transition:
        background-color var(--md-sys-motion-duration-short4, 200ms) var(--md-sys-motion-easing-standard, ease),
        box-shadow var(--md-sys-motion-duration-short4, 200ms) var(--md-sys-motion-easing-standard, ease);
}

:deep(.m3-chat-dropper.chat-input-main:hover:not(:focus-within)) {
    background: color-mix(in srgb, var(--md-sys-color-on-surface) 8%, var(--md-sys-color-surface-container-high)) !important;
}

:deep(.m3-chat-dropper.chat-input-main:focus-within) {
    box-shadow: var(--md-sys-elevation-level1) !important;
}

/* ── Inner spacing ── */
:deep(.m3-chat-dropper .chat-input-inner-container) {
    margin: 0 !important;
    padding: 0.5rem 0 !important;
    gap: 0 !important;
}

/* Notices above the editor keep clear of the pill's rounded edge.
   `section` is the interrupted connector read, whose status lives inside it. */
:deep(.m3-chat-dropper .chat-input-inner-container > :is([role='status'], [role='alert'], section)) {
    padding: 0.25rem 1.25rem 0.5rem;
}

/* ── Hide model selector & composer actions ── */
:deep(.m3-chat-dropper .chat-input-composer-actions),
:deep(.m3-chat-dropper .chat-input-model-select),
:deep(.m3-chat-dropper .chat-input-bottom-controls-left > span) {
    display: none !important;
}

/* ── Bottom controls: anchor to bottom of pill ── */
:deep(.m3-chat-dropper .chat-input-bottom-controls) {
    position: absolute !important;
    left: 0;
    right: 0;
    bottom: 0;
    top: auto;
    height: 3.5rem;
    margin: 0 !important;
    padding: 0 !important;
    flex-wrap: nowrap !important;
    gap: 0 !important;
    pointer-events: none;
}

:deep(.m3-chat-dropper .chat-input-bottom-controls-left),
:deep(.m3-chat-dropper .chat-input-bottom-controls-right) {
    position: absolute !important;
    bottom: 0;
    top: 0;
    display: flex;
    align-items: center;
    gap: 0.25rem;
    flex: none !important;
    min-width: 0 !important;
    pointer-events: auto;
}

:deep(.m3-chat-dropper .chat-input-bottom-controls-left) {
    left: 0.5rem;
}

:deep(.m3-chat-dropper .chat-input-bottom-controls-right) {
    right: 0.5rem;
}

/* ── Editor area ── */
:deep(.m3-chat-dropper .chat-input-editor-container) {
    min-height: 2.5rem !important;
    max-height: var(--chat-input-mobile-max-height, min(10rem, 30cqh)) !important;
    padding: 0 3.75rem 0 6.5rem !important;
    background: transparent;
    overflow-y: auto;
    scrollbar-width: thin;
    scrollbar-color: color-mix(in srgb, var(--md-outline) 25%, transparent) transparent;
}

:deep(.m3-chat-dropper.chat-input-main--has-attachments .chat-input-editor-container) {
    max-height: var(--chat-input-mobile-max-height, min(10rem, 20cqh)) !important;
}

@container chat-pane (height <= 500px) {
    :deep(.m3-chat-dropper.chat-input-main--has-attachments .chat-input-editor-container) {
        max-height: var(--chat-input-mobile-max-height, 12cqh) !important;
    }
}

:deep(.m3-chat-dropper .chat-input-editor) {
    min-height: 2.5rem !important;
    display: flex;
    align-items: center;
    padding: 0;
}

:deep(.m3-chat-dropper .ProseMirror) {
    width: 100%;
    padding: 0;
    /* body-large */
    font-size: var(--md-sys-typescale-body-large-size, 1rem);
    line-height: var(--md-sys-typescale-body-large-line-height, 1.5rem);
    color: var(--md-sys-color-on-surface);
    font-weight: 400;
    letter-spacing: var(--md-sys-typescale-body-large-tracking, 0.5px);
}

:deep(.m3-chat-dropper .ProseMirror p) {
    margin: 0;
    width: 100%;
}

:deep(.m3-chat-dropper .ProseMirror p.is-editor-empty:first-child::before) {
    font-weight: 400;
    font: inherit;
    letter-spacing: inherit;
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
}

/* ── Standard icon buttons (attach / settings): 40dp, 24dp glyph ── */
:deep(.m3-chat-dropper .chat-input-attachment-btn button),
:deep(.m3-chat-dropper .chat-input-settings-btn button) {
    min-height: 2.5rem;
    width: 2.5rem;
    height: 2.5rem;
    padding: 0;
    border: 0;
    border-radius: var(--md-sys-shape-corner-full, 9999px);
    background: transparent !important;
    box-shadow: none !important;
    color: var(--md-sys-color-on-surface-variant) !important;
    scale: none;
}

:deep(.m3-chat-dropper .chat-input-attachment-btn .iconify),
:deep(.m3-chat-dropper .chat-input-settings-btn .iconify),
:deep(.m3-chat-dropper .chat-input-attachment-btn .w-4),
:deep(.m3-chat-dropper .chat-input-settings-btn .w-4) {
    width: 1.5rem !important;
    height: 1.5rem !important;
}

/*
 * ── Send: filled icon button (primary); Stop: filled icon button (error) ──
 * Pressing morphs the full corners toward medium (12dp), the M3 Expressive
 * shape-morph press feedback, on the fast spatial spring.
 */
:deep(.m3-chat-dropper .chat-input-send-btn),
:deep(.m3-chat-dropper .chat-input-stop-btn) {
    flex: 0 0 2.5rem;
    min-width: 2.5rem;
    min-height: 2.5rem;
    width: 2.5rem;
    height: 2.5rem;
    aspect-ratio: 1 / 1;
    padding: 0 !important;
    border: 0;
    /* Half the 40dp height rather than corner-full, so the press morph animates from the first frame. */
    border-radius: 20px;
    background: var(--md-sys-color-primary) !important;
    color: var(--md-sys-color-on-primary) !important;
    box-shadow: none;
    scale: none;
    transition:
        border-radius var(--md-sys-motion-spring-fast-spatial-duration, 200ms) var(--md-sys-motion-spring-fast-spatial, ease),
        box-shadow var(--md-sys-motion-duration-short4, 200ms) var(--md-sys-motion-easing-standard, ease),
        background-color var(--md-sys-motion-duration-short4, 200ms) var(--md-sys-motion-easing-standard, ease);
}

:deep(.m3-chat-dropper .chat-input-send-btn:hover:not(:disabled)),
:deep(.m3-chat-dropper .chat-input-stop-btn:hover) {
    box-shadow: var(--md-sys-elevation-level1);
}

:deep(.m3-chat-dropper .chat-input-send-btn:active:not(:disabled)),
:deep(.m3-chat-dropper .chat-input-stop-btn:active) {
    border-radius: var(--md-sys-shape-corner-medium, 12px);
    box-shadow: none;
}

/* M3 disabled: 12% on-surface container, 38% on-surface icon. */
:deep(.m3-chat-dropper .chat-input-send-btn:disabled) {
    background: color-mix(in srgb, var(--md-sys-color-on-surface) 12%, transparent) !important;
    color: color-mix(in srgb, var(--md-sys-color-on-surface) 38%, transparent) !important;
    opacity: 1;
    box-shadow: none;
    cursor: default;
}

:deep(.m3-chat-dropper .chat-input-send-btn .iconify),
:deep(.m3-chat-dropper .chat-input-stop-btn .iconify),
:deep(.m3-chat-dropper .chat-input-send-btn .w-4),
:deep(.m3-chat-dropper .chat-input-stop-btn .w-4) {
    width: 1.5rem !important;
    height: 1.5rem !important;
}

:deep(.m3-chat-dropper .chat-input-stop-btn) {
    background: var(--md-sys-color-error) !important;
    color: var(--md-sys-color-on-error) !important;
}

/* ── Attachments grid: above input like ChatGPT ── */
:deep(.m3-chat-dropper .chat-input-attachments) {
    order: -1;
    position: relative;
    z-index: 1;
    margin: 0.75rem 0.75rem 0;
    padding: 0;
    gap: 0.5rem;
}

/* ── Responsive ── */
@media (width < 768px), (pointer: coarse) {
    .m3-chat-shell {
        padding: 0 0.5rem;
    }

    :deep(.m3-chat-dropper .chat-input-editor),
    :deep(.m3-chat-dropper .ProseMirror) {
        font-size: 1rem;
    }

    /*
     * iOS WebKit paints the contenteditable caret at the full inherited line
     * height. The site-wide 1.45 input line-height produces a 23.2px caret
     * beside a 16px placeholder, so constrain this compact composer to 20px.
     */
    :deep(.m3-chat-dropper .ProseMirror),
    :deep(.m3-chat-dropper .ProseMirror p) {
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
        .m3-chat-dropper
            .ProseMirror:focus:has(p.is-editor-empty:first-child)
    ) {
        caret-color: transparent;
    }

    :deep(
        .m3-chat-dropper
            .ProseMirror:focus
            p.is-editor-empty:first-child::after
    ) {
        content: '';
        position: absolute;
        inset-inline-start: -2px;
        inset-block-start: 50%;
        width: 2px;
        height: 1rem;
        border-radius: 999px;
        background: var(--md-sys-color-primary);
        transform: translateY(-50%);
        pointer-events: none;
        animation: m3-mobile-caret-blink 1.05s steps(1, end) infinite;
    }

    /* The container's padding (below) supplies the rest of the 2.25rem single-line
       height, so a multiline draft keeps the same air above and below its text. */
    :deep(.m3-chat-dropper .chat-input-editor) {
        min-height: 1.5rem !important;
    }

    /* Buttons own their touch targets; wrappers must not add width. */
    :deep(.m3-chat-dropper .chat-input-attachment-btn),
    :deep(.m3-chat-dropper .chat-input-settings-btn),
    :deep(.m3-chat-dropper .chat-input-bottom-controls-right) {
        min-width: 0;
    }

    :deep(.m3-chat-dropper .chat-input-editor-container) {
        min-height: 2.5rem !important;
        padding: 0.5rem 3.5rem 0.5rem 6rem !important;
    }

    /* Single-line search bar is 56dp; controls fill it so icons center vertically. */
    :deep(.m3-chat-dropper .chat-input-bottom-controls) {
        height: 3.5rem;
    }

    :deep(.m3-chat-dropper .chat-input-inner-container) {
        padding: 0.5rem 0 !important;
    }

    :deep(.m3-chat-dropper .chat-input-bottom-controls-left) {
        left: 0.5rem;
        gap: 0.25rem;
    }

    /* (56dp - 40dp) / 2: the same 8dp inset on every side of the bar. */
    :deep(.m3-chat-dropper .chat-input-bottom-controls-right) {
        right: 0.5rem;
    }

    :deep(.m3-chat-dropper .chat-input-attachments) {
        margin: 0.5rem 0.5rem 0;
    }

    :deep(.m3-chat-dropper.chat-input-main .chat-input-bottom-controls-left .chat-input-attachment-btn > button),
    :deep(.m3-chat-dropper.chat-input-main .chat-input-bottom-controls-left .chat-input-settings-btn button) {
        position: relative;
        min-width: 40px !important;
        min-height: 40px !important;
        width: 40px !important;
        height: 40px !important;
        padding: 0 !important;
    }

    :deep(.m3-chat-dropper.chat-input-main .chat-input-bottom-controls-left .chat-input-attachment-btn > button::before),
    :deep(.m3-chat-dropper.chat-input-main .chat-input-bottom-controls-left .chat-input-settings-btn button::before) {
        content: '';
        position: absolute;
        inset: -4px -2px;
        width: auto;
        height: auto;
        transform: none;
    }

    :deep(.m3-chat-dropper.chat-input-main .chat-input-bottom-controls-right .chat-input-send-btn),
    :deep(.m3-chat-dropper.chat-input-main .chat-input-bottom-controls-right .chat-input-stop-btn) {
        position: relative;
        flex-basis: 40px;
        min-width: 40px !important;
        min-height: 40px !important;
        width: 40px !important;
        height: 40px !important;
        padding: 0 !important;
    }

    /* Edge control: extend the 40dp circle to a 48dp touch target. */
    :deep(.m3-chat-dropper.chat-input-main .chat-input-bottom-controls-right .chat-input-send-btn::before),
    :deep(.m3-chat-dropper.chat-input-main .chat-input-bottom-controls-right .chat-input-stop-btn::before) {
        content: '';
        position: absolute;
        inset: -4px;
        width: auto;
        height: auto;
        transform: none;
    }

    :deep(.m3-chat-dropper .chat-input-attachment-btn .iconify),
    :deep(.m3-chat-dropper .chat-input-settings-btn .iconify),
    :deep(.m3-chat-dropper .chat-input-send-btn .iconify),
    :deep(.m3-chat-dropper .chat-input-stop-btn .iconify) {
        width: 1.5rem !important;
        height: 1.5rem !important;
        min-width: 1.5rem;
        min-height: 1.5rem;
    }

}

/* Keep narrow desktop split panes usable without changing the mobile search-bar composer. */
@media (min-width: 768px) {
    @container (max-width: 480px) {
        :deep(.m3-chat-dropper .chat-input-inner-container) {
            padding: 0.5rem 0.75rem !important;
            gap: 0.5rem !important;
        }

        /* Text starts on the attach icon's edge, clear of the 28dp corner. */
        :deep(.m3-chat-dropper .chat-input-editor-container) {
            padding: 0 0.5rem !important;
        }

        :deep(.m3-chat-dropper .chat-input-bottom-controls) {
            position: static !important;
            height: auto;
            min-height: 44px;
            pointer-events: auto;
        }

        :deep(.m3-chat-dropper .chat-input-bottom-controls-left),
        :deep(.m3-chat-dropper .chat-input-bottom-controls-right) {
            position: static !important;
        }

        :deep(.m3-chat-dropper .chat-input-bottom-controls-left) {
            flex: 1 !important;
        }
    }
}

:deep(.m3-chat-dropper.chat-input-main--has-compat .chat-input-editor-container) {
    padding-right: 6rem !important;
}

/* A multiline draft takes the pill's full width; the controls move to a row
   below it instead of narrowing every line between the icons. */
@media (width < 768px), (pointer: coarse) {
    :deep(.m3-chat-dropper.chat-input-main--multiline .chat-input-inner-container) {
        padding: 0.5rem 0.5rem 0 !important;
    }

    :deep(.m3-chat-dropper.chat-input-main--multiline .chat-input-editor-container) {
        padding: 0.25rem 0.5rem !important;
    }

    :deep(.m3-chat-dropper.chat-input-main--multiline .chat-input-bottom-controls) {
        position: static !important;
        height: 3.5rem;
        pointer-events: auto;
    }

    :deep(.m3-chat-dropper.chat-input-main--multiline .chat-input-bottom-controls-left),
    :deep(.m3-chat-dropper.chat-input-main--multiline .chat-input-bottom-controls-right) {
        position: static !important;
    }

    :deep(.m3-chat-dropper.chat-input-main--multiline .chat-input-bottom-controls-left) {
        flex: 1 !important;
    }
}

@keyframes m3-mobile-caret-blink {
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
:deep(.m3-chat-dropper.chat-input-main--has-quote:not(.chat-input-main--multiline) .chat-input-editor-container) {
    padding-inline-end: 6rem !important;
}
</style>
