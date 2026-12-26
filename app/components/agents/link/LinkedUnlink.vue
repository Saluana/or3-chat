<script setup lang="ts">
/** Makes this browser forget the computer it is linked to, after asking once. */
import { ref } from 'vue';
import { useLinkedDevice } from '~/composables/agents/linked/useLinkedDevice';

const device = useLinkedDevice()!;
const asking = ref(false);
</script>

<template>
    <div v-if="device.unlink" class="linked-unlink">
        <template v-if="asking">
            <p>Unlink this browser from {{ device.hostName }}? Your chats stay there. You can link it again from OR3 on that computer.</p>
            <div>
                <UButton size="sm" color="error" data-confirm-unlink @click="device.unlink()">Unlink</UButton>
                <UButton size="sm" color="neutral" variant="ghost" @click="asking = false">Cancel</UButton>
            </div>
        </template>
        <UButton v-else size="sm" color="neutral" variant="ghost" data-unlink @click="asking = true">Unlink this browser</UButton>
    </div>
</template>

<style scoped>
.linked-unlink { font-size: 0.8125rem; color: var(--md-on-surface-variant); }
.linked-unlink p { margin: 0 0 0.5rem; overflow-wrap: anywhere; }
.linked-unlink div { display: flex; gap: 0.5rem; }
</style>
