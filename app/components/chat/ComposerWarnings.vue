<script setup lang="ts">
import { ref } from 'vue';
import { useTimeoutFn } from '@vueuse/core';
import { useIcon } from '~/composables/useIcon';

defineProps<{ title?: string }>();
const emit = defineEmits<{ chooseModel: [] }>();
const warning = useIcon('ui.warning');
const open = ref(false);
let preview = false;
const { start: showSoon, stop: cancelShow } = useTimeoutFn(() => {
    preview = true;
    open.value = true;
}, 180, { immediate: false });
const { start: hideSoon, stop: cancelHide } = useTimeoutFn(() => {
    if (preview) open.value = false;
}, 220, { immediate: false });

function enter(event: PointerEvent) {
    if (event.pointerType !== 'mouse') return;
    cancelHide();
    if (!open.value) showSoon();
}
function leave() {
    cancelShow();
    if (preview) hideSoon();
}
function toggle(value: boolean) {
    cancelShow();
    cancelHide();
    preview = false;
    open.value = value;
}
function show() {
    toggle(true);
}
function close() {
    toggle(false);
}
defineExpose({ show, close });
</script>

<template>
    <UPopover :open="open" @update:open="toggle"
        :content="{ side: 'top', align: 'end', sideOffset: 8,
            onOpenAutoFocus: (event: Event) => { if (preview) event.preventDefault(); },
            onCloseAutoFocus: (event: Event) => { if (preview) event.preventDefault(); } }"
        :ui="{ content: 'w-72 max-w-[calc(100vw-2rem)] p-0! rounded-xl bg-default ring-1 ring-default shadow-lg' }">
        <UButton type="button" square variant="ghost" color="warning"
            class="chat-input-compatibility-btn size-9 justify-center max-md:size-11"
            :icon="warning" :aria-label="title ? 'Attachment compatibility' : 'Chat warnings'"
            @pointerenter="enter" @pointerleave="leave"
            @blur="leave" />
        <template #content>
            <div class="grid gap-3 max-h-[min(60dvh,28rem)] overflow-y-auto wrap-anywhere p-4 text-sm text-default" @click.stop @pointerenter="cancelHide()" @pointerleave="leave"
                @focusin="preview = false">
                <div v-if="title">
                    <div class="flex items-center gap-2">
                        <UIcon :name="warning" class="size-4 shrink-0 text-(--ui-warning)" aria-hidden="true" />
                        <p class="text-sm font-semibold leading-5 text-(--ui-text-highlighted)">{{ title }}</p>
                    </div>
                    <p class="mt-1.5 text-sm leading-5 text-(--ui-text-muted)">Switch models or remove the attachment to send.</p>
                    <UButton type="button" size="sm" color="primary" variant="solid" class="mt-3 h-10! min-h-10! px-3! py-0! text-sm! leading-5!"
                        @click.stop="toggle(false); emit('chooseModel')">Choose model</UButton>
                </div>
                <slot />
            </div>
        </template>
    </UPopover>
</template>
