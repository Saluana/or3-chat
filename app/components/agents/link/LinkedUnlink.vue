<script setup lang="ts">
/** Makes this browser forget the computer it is linked to, after asking once. */
import { ref, useId } from 'vue';
import { useLinkedDevice } from '~/composables/agents/linked/useLinkedDevice';
import { refocus } from './refocus';

const device = useLinkedDevice()!;
const asking = ref(false);
const root = ref<HTMLElement>();
const id = useId();
function ask(open: boolean) {
    asking.value = open;
    void refocus(root.value, open ? '[data-keep-linked]' : '[data-unlink]');
}
</script>

<template>
    <div v-if="device.unlink" ref="root" class="linked-unlink">
        <div v-if="asking" role="group" :aria-labelledby="id" @keydown.esc.prevent.stop="ask(false)">
            <p :id="id">Unlink this browser from {{ device.hostName }}? Your chats stay there. You can link it again from OR3 on that computer.</p>
            <div class="linked-unlink__actions">
                <UButton size="sm" color="error" data-confirm-unlink @click="device.unlink()">Unlink</UButton>
                <UButton size="sm" color="neutral" variant="ghost" data-keep-linked @click="ask(false)">Cancel</UButton>
            </div>
        </div>
        <UButton v-else size="sm" color="neutral" variant="ghost" data-unlink @click="ask(true)">Unlink this browser</UButton>
    </div>
</template>

<style scoped>
.linked-unlink { font-size: 0.8125rem; color: var(--md-on-surface-variant); }
.linked-unlink p { margin: 0 0 0.5rem; color: var(--md-on-surface); overflow-wrap: anywhere; }
.linked-unlink__actions { display: flex; gap: 0.5rem; }
/* In the base layer so it beats the app's smaller height for every button on a phone. */
@media (pointer: coarse) {
    @layer base { .linked-unlink :deep(button) { min-height: calc(44px / var(--app-ui-zoom, 1)) !important; } }
}
</style>
