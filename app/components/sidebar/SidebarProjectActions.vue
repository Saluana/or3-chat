<script setup lang="ts">
import { nextTick, ref } from 'vue';
import { useSidebarActionMenu } from '~/composables/sidebar/useSidebarActionMenu';
import { useIcon } from '~/composables/useIcon';
import { useSidebarProjectActionButtonProps } from '~/composables/sidebar/useSidebarProjectActionButtonProps';
defineProps<{ name: string; disabled?: boolean }>();
const emit = defineEmits<{ rename: []; delete: [] }>();
// Close the menu when an action opens its dialog so it doesn't linger behind it.
const menuOpen = useSidebarActionMenu();
// Recycled project rows should initialize their popover only when first used.
// Keep it afterward so Reka owns closing and focus restoration.
const menuMounted = ref(false);
const popoverTrigger = ref<{ $el?: Element } | null>(null);
// The placeholder is replaced by the popover's own trigger. If it held focus,
// hand focus to the replacement instead of dropping it to the page (which
// flashed the focus ring away and lost the menu's return target).
function mountMenu(event: MouseEvent) {
    const placeholder = event.currentTarget;
    const placeholderFocused = placeholder instanceof Element && placeholder === document.activeElement;
    menuMounted.value = true;
    menuOpen.value = true;
    if (!placeholderFocused) return;
    void nextTick(() => {
        const active = document.activeElement;
        if (active && active !== document.body) return;
        const trigger = popoverTrigger.value?.$el;
        if (trigger instanceof HTMLElement) trigger.focus({ preventScroll: true });
    });
}
const moreIcon = useIcon('ui.more');
const editIcon = useIcon('ui.edit');
const trashIcon = useIcon('ui.trash');
const renameButtonProps = useSidebarProjectActionButtonProps({
    identifier: 'sidebar.project-rename',
    icon: editIcon,
});
const deleteButtonProps = useSidebarProjectActionButtonProps({
    identifier: 'sidebar.project-delete',
    icon: trashIcon,
});
</script>

<template>
    <UButton
        v-if="!menuMounted"
        :icon="moreIcon"
        class="project-more-btn"
        :aria-label="`Project actions for ${name}`"
        aria-haspopup="dialog"
        :aria-expanded="false"
        :disabled="disabled"
        color="neutral"
        variant="ghost"
        size="xs"
        square
        @click.stop="mountMenu"
    />
    <UPopover v-else v-model:open="menuOpen" :content="{ side: 'right', align: 'start', sideOffset: 6, hideWhenDetached: true }">
        <UButton
            ref="popoverTrigger"
            :icon="moreIcon"
            class="project-more-btn"
            :aria-label="`Project actions for ${name}`"
            :disabled="disabled"
            color="neutral"
            variant="ghost"
            size="xs"
            square
            @click.stop
        />
        <template #content>
            <div class="or3-action-menu project-menu-content p-1 w-48">
                <template v-if="$slots.default">
                    <slot :close="() => { menuOpen = false; }" />
                    <div class="my-1 border-t border-[color:var(--md-border-color)]/30" />
                </template>
                <UButton
                    v-bind="renameButtonProps"
                    class="w-full justify-start"
                    @click.stop.prevent="menuOpen = false; emit('rename')"
                >Rename project</UButton>
                <UButton
                    v-bind="deleteButtonProps"
                    class="w-full justify-start text-[var(--md-error)]"
                    @click.stop.prevent="menuOpen = false; emit('delete')"
                >Delete project</UButton>
            </div>
        </template>
    </UPopover>
</template>
