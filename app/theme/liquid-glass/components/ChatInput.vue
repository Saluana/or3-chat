<template>
    <div class="liquid-glass2-chat-shell">
        <!-- Props and listeners fall through; a container width of 1 keeps the
             favourite-model chips hidden. -->
        <ChatInputDropper class="liquid-glass2-chat-dropper" v-bind="$attrs" :container-width="1" />
    </div>
</template>

<script setup lang="ts">
import ChatInputDropper from '~/components/chat/ChatInputDropper.vue';

defineOptions({ inheritAttrs: false });
</script>

<style scoped>
/* ── Shell: centers & constrains the input ── */
.liquid-glass2-chat-shell {
    container-type: inline-size;
    width: 100%;
    max-width: 720px;
    margin: 0 auto;
    padding: 0 1rem;
}

/* ── Pill container ── */
:deep(.liquid-glass2-chat-dropper.chat-input-main) {
    overflow: visible;
}

:deep(.liquid-glass2-chat-dropper.chat-input-main:hover:not(:focus-within)) {
    border-color: color-mix(in srgb, var(--md-outline) 90%, var(--md-on-surface));
    box-shadow: var(--app-elevation-medium);
}

:deep(.liquid-glass2-chat-dropper.chat-input-main:focus-within) {
    border-color: var(--md-outline);
    box-shadow:
        0 0 0 4px color-mix(in srgb, var(--md-outline) 60%, transparent),
        var(--app-elevation-medium);
}

/* ── Inner spacing ── */
:deep(.liquid-glass2-chat-dropper .chat-input-inner-container) {
    margin: 0 !important;
    padding: 0.5rem 0 !important;
    gap: 0 !important;
}

/* Notices above the editor keep clear of the pill's rounded edge.
   `section` is the interrupted connector read, whose status lives inside it. */
:deep(.liquid-glass2-chat-dropper .chat-input-inner-container > :is([role='status'], [role='alert'], section)) {
    padding: 0.25rem 1.25rem 0.5rem;
}

/* ── Hide model selector & composer actions ── */
:deep(.liquid-glass2-chat-dropper .chat-input-composer-actions),
:deep(.liquid-glass2-chat-dropper .chat-input-model-select),
:deep(.liquid-glass2-chat-dropper .chat-input-bottom-controls-left > span) {
    display: none !important;
}

/* ── Bottom controls: anchor to bottom of pill ── */
:deep(.liquid-glass2-chat-dropper .chat-input-bottom-controls) {
    position: absolute !important;
    left: 0;
    right: 0;
    bottom: 0;
    height: 3.5rem;
    flex-wrap: nowrap !important;
    gap: 0 !important;
    pointer-events: none;
}

:deep(.liquid-glass2-chat-dropper .chat-input-bottom-controls-left),
:deep(.liquid-glass2-chat-dropper .chat-input-bottom-controls-right) {
    position: absolute !important;
    bottom: 0;
    top: 0;
    gap: 0.25rem;
    flex: none !important;
    min-width: 0 !important;
    pointer-events: auto;
}

:deep(.liquid-glass2-chat-dropper .chat-input-bottom-controls-left) {
    left: 0.75rem;
}

:deep(.liquid-glass2-chat-dropper .chat-input-bottom-controls-right) {
    right: 0.75rem;
}

/* ── Editor area ── */
:deep(.liquid-glass2-chat-dropper .chat-input-editor-container) {
    min-height: 2.5rem !important;
    max-height: var(--chat-input-mobile-max-height, min(10rem, 30cqh)) !important;
    padding: 0 3.25rem 0 5.5rem !important;
    scrollbar-color: color-mix(in srgb, var(--md-outline) 25%, transparent) transparent;
}

:deep(.liquid-glass2-chat-dropper.chat-input-main--has-attachments .chat-input-editor-container) {
    max-height: var(--chat-input-mobile-max-height, min(10rem, 20cqh)) !important;
}

@container chat-pane (height <= 500px) {
    :deep(.liquid-glass2-chat-dropper.chat-input-main--has-attachments .chat-input-editor-container) {
        max-height: var(--chat-input-mobile-max-height, 12cqh) !important;
    }
}

:deep(.liquid-glass2-chat-dropper .chat-input-editor) {
    min-height: 2.5rem !important;
    display: flex;
    align-items: center;
}

:deep(.liquid-glass2-chat-dropper .ProseMirror) {
    letter-spacing: -0.003em;
}

:deep(.liquid-glass2-chat-dropper .ProseMirror p.is-editor-empty:first-child::before) {
    /*
     * Keep the placeholder in the same inline formatting context as the
     * contenteditable caret. An absolutely positioned pseudo-element gets a
     * different baseline in iOS WebKit, which makes the caret look too high.
     */
    position: static;
    float: left;
    /* Keep a paintable line for ellipsis without adding a second line box. */
    margin-block-end: -1lh;
    max-inline-size: 100%;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    inset: auto;
    margin-inline-start: -2px;
}

/* ── Action buttons (attach / settings) ── */
:deep(.liquid-glass2-chat-dropper .chat-input-attachment-btn button),
:deep(.liquid-glass2-chat-dropper .chat-input-settings-btn button) {
    border: 0;
    border-radius: 50%;
    color: var(--liquid-glass-sb-icon) !important;
    /* Owns its press transform; skip the shared button scale. */
    transition-property: background-color, color, transform;
}

:deep(.liquid-glass2-chat-dropper .chat-input-attachment-btn button:hover),
:deep(.liquid-glass2-chat-dropper .chat-input-settings-btn button:hover) {
    /* Translucent, so it reads on the pill in both modes (dark pill ≠ surface). */
    background: color-mix(in srgb, var(--md-on-surface) 10%, transparent) !important;
    color: var(--md-primary) !important;
}

:deep(.liquid-glass2-chat-dropper .chat-input-attachment-btn button:active),
:deep(.liquid-glass2-chat-dropper .chat-input-settings-btn button:active) {
    transform: scale(0.95);
}

/* ── Send / Stop button ── */
:deep(.liquid-glass2-chat-dropper .chat-input-send-btn),
:deep(.liquid-glass2-chat-dropper .chat-input-stop-btn) {
    flex: 0 0 2rem;
    min-width: 2rem;
    min-height: 2rem;
    padding: 0 !important;
    transition-property: background-color, box-shadow, opacity, transform;
}

/* Keep the glass gradient opaque throughout the hover transition. */
@media (hover: hover) {
    :deep(.liquid-glass2-chat-dropper .chat-input-send-btn:hover:not(:disabled, [aria-disabled='true'])) {
        --lg-action-fill: var(--md-primary-hover);
    }
}

:deep(.liquid-glass2-chat-dropper .chat-input-stop-btn:hover) {
    background: var(--md-error-hover, var(--md-error)) !important;
}

:deep(.liquid-glass2-chat-dropper .chat-input-send-btn:active:not(:disabled)),
:deep(.liquid-glass2-chat-dropper .chat-input-stop-btn:active) {
    transform: scale(0.94);
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.1);
}

:deep(.liquid-glass2-chat-dropper .chat-input-send-btn:disabled) {
    cursor: default;
}

:deep(.liquid-glass2-chat-dropper .chat-input-send-btn .w-4),
:deep(.liquid-glass2-chat-dropper .chat-input-stop-btn .w-4) {
    width: 0.875rem;
    height: 0.875rem;
}

:deep(.liquid-glass2-chat-dropper .chat-input-stop-btn) {
    background: var(--md-error) !important;
    box-shadow:
        0 1px 3px rgba(0, 0, 0, 0.12),
        0 2px 8px -2px color-mix(in srgb, var(--md-error) 30%, transparent);
}

/* ── Attachments grid: above input like ChatGPT ── */
:deep(.liquid-glass2-chat-dropper .chat-input-attachments) {
    order: -1;
    z-index: 1;
    margin: 0.75rem 0.75rem 0;
    gap: 0.5rem;
}

/* ── Responsive ── */
@media (width < 768px), (pointer: coarse) {
    .liquid-glass2-chat-shell {
        padding: 0 0.5rem;
    }

    /*
     * iOS WebKit paints the contenteditable caret at the full inherited line
     * height. The site-wide 1.45 input line-height produces a 23.2px caret
     * beside a 16px placeholder, so constrain this compact composer to 20px.
     */
    :deep(.liquid-glass2-chat-dropper .ProseMirror),
    :deep(.liquid-glass2-chat-dropper .ProseMirror p) {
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
        .liquid-glass2-chat-dropper
            .ProseMirror:focus:has(p.is-editor-empty:first-child)
    ) {
        caret-color: transparent;
    }

    :deep(
        .liquid-glass2-chat-dropper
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
        background: #007aff;
        transform: translateY(-50%);
        pointer-events: none;
        animation: liquid-glass-mobile-caret-blink 1.05s steps(1, end) infinite;
    }

    /* The container's padding (below) supplies the rest of the 2.25rem single-line
       height, so a multiline draft keeps the same air above and below its text. */
    :deep(.liquid-glass2-chat-dropper .chat-input-editor) {
        min-height: 1.5rem !important;
    }

    /* Buttons own their touch targets; wrappers must not add width. */
    :deep(.liquid-glass2-chat-dropper .chat-input-attachment-btn),
    :deep(.liquid-glass2-chat-dropper .chat-input-settings-btn),
    :deep(.liquid-glass2-chat-dropper .chat-input-bottom-controls-right) {
        min-width: 0;
    }

    :deep(.liquid-glass2-chat-dropper .chat-input-editor-container) {
        min-height: 2.25rem !important;
        padding: 0.375rem 3rem 0.375rem 5.25rem !important;
    }

    /* Single-line pill is 3rem; controls fill it so icons center vertically. */
    :deep(.liquid-glass2-chat-dropper .chat-input-bottom-controls) {
        height: 3rem;
    }

    :deep(.liquid-glass2-chat-dropper .chat-input-inner-container) {
        padding: 0.375rem 0 !important;
    }

    :deep(.liquid-glass2-chat-dropper .chat-input-bottom-controls-left) {
        left: 0.5rem;
    }

    /* (3rem - 32px) / 2: same 8px inset on every side of the pill. */
    :deep(.liquid-glass2-chat-dropper .chat-input-bottom-controls-right) {
        right: 0.5rem;
    }

    :deep(.liquid-glass2-chat-dropper .chat-input-attachments) {
        margin: 0.5rem 0.5rem 0;
    }

    /* 40 × 44px hit areas. Split the 4px gap and use the free space on the outside. */
    :deep(.liquid-glass2-chat-dropper.chat-input-main .chat-input-bottom-controls-left .chat-input-attachment-btn > button::before),
    :deep(.liquid-glass2-chat-dropper.chat-input-main .chat-input-bottom-controls-left .chat-input-settings-btn button::before) {
        content: '';
        position: absolute;
        inset: -6px;
        width: auto;
        height: auto;
        transform: none;
    }

    :deep(.liquid-glass2-chat-dropper.chat-input-main .chat-input-bottom-controls-left .chat-input-attachment-btn > button::before) {
        inset-inline-end: -2px;
    }

    :deep(.liquid-glass2-chat-dropper.chat-input-main .chat-input-bottom-controls-left .chat-input-settings-btn button::before) {
        inset-inline-start: -2px;
    }

    /* Edge control: extend the 32px circle to a 44px touch target. */
    :deep(.liquid-glass2-chat-dropper.chat-input-main .chat-input-bottom-controls-right .chat-input-send-btn::before),
    :deep(.liquid-glass2-chat-dropper.chat-input-main .chat-input-bottom-controls-right .chat-input-stop-btn::before) {
        content: '';
        position: absolute;
        inset: -6px;
        width: auto;
        height: auto;
        transform: none;
    }

    :deep(.liquid-glass2-chat-dropper .chat-input-attachment-btn .iconify),
    :deep(.liquid-glass2-chat-dropper .chat-input-settings-btn .iconify),
    :deep(.liquid-glass2-chat-dropper .chat-input-send-btn .iconify),
    :deep(.liquid-glass2-chat-dropper .chat-input-stop-btn .iconify) {
        min-width: 1.125rem;
        min-height: 1.125rem;
    }
}

/* Keep narrow desktop split panes usable without changing liquid-glass's mobile pill. */
@media (min-width: 768px) {
    @container (max-width: 480px) {
        :deep(.liquid-glass2-chat-dropper .chat-input-inner-container) {
            gap: 0.5rem !important;
        }

        :deep(.liquid-glass2-chat-dropper .chat-input-editor-container) {
            padding: 0 !important;
        }

        :deep(.liquid-glass2-chat-dropper .chat-input-bottom-controls) {
            position: static !important;
            height: auto;
            min-height: 44px;
            pointer-events: auto;
        }

        :deep(.liquid-glass2-chat-dropper .chat-input-bottom-controls-left),
        :deep(.liquid-glass2-chat-dropper .chat-input-bottom-controls-right) {
            position: static !important;
        }

        :deep(.liquid-glass2-chat-dropper .chat-input-bottom-controls-left) {
            flex: 1 !important;
        }
    }
}

:deep(.liquid-glass2-chat-dropper.chat-input-main--has-compat .chat-input-editor-container) {
    padding-right: 6rem !important;
}

/* A multiline draft takes the pill's full width; the controls move to a row
   below it instead of narrowing every line between the icons. */
@media (width < 768px), (pointer: coarse) {
    :deep(.liquid-glass2-chat-dropper.chat-input-main--multiline .chat-input-inner-container) {
        padding: 0.5rem 0.5rem 0 !important;
    }

    :deep(.liquid-glass2-chat-dropper.chat-input-main--multiline .chat-input-editor-container) {
        padding: 0.25rem 0.5rem !important;
    }

    :deep(.liquid-glass2-chat-dropper.chat-input-main--multiline .chat-input-bottom-controls) {
        position: static !important;
        height: 3rem;
        pointer-events: auto;
    }

    :deep(.liquid-glass2-chat-dropper.chat-input-main--multiline .chat-input-bottom-controls-left),
    :deep(.liquid-glass2-chat-dropper.chat-input-main--multiline .chat-input-bottom-controls-right) {
        position: static !important;
    }

    :deep(.liquid-glass2-chat-dropper.chat-input-main--multiline .chat-input-bottom-controls-left) {
        flex: 1 !important;
    }
}

@keyframes liquid-glass-mobile-caret-blink {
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
:deep(.liquid-glass2-chat-dropper.chat-input-main--has-quote:not(.chat-input-main--multiline) .chat-input-editor-container) {
    padding-inline-end: 6rem !important;
}
</style>
