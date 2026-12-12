<script setup lang="ts">
import { inject, nextTick, ref, type Ref } from 'vue';
import { useState } from '#imports';

// Editing happens in place on an empty chat, so close the dashboard and hand off.
const dashboardOpen = inject<Ref<boolean> | null>('or3:dashboard-modal-open', null);
const request = useState<{ id: number; claimed: boolean }>('workspace-home-edit-request', () => ({ id: 0, claimed: true }));
const unclaimed = ref(false);

async function customize() {
    unclaimed.value = false;
    request.value = { id: request.value.id + 1, claimed: false };
    await nextTick();
    if (!request.value.claimed) {
        unclaimed.value = true;
        return;
    }
    if (dashboardOpen) dashboardOpen.value = false;
}
</script>

<template>
    <div class="dashboard-page-frame space-y-3">
        <p class="text-sm text-muted">
            Choose what members see when they start a new chat. You edit the start screen directly on an empty chat; nothing changes for members until you publish.
        </p>
        <UButton icon="i-lucide-paintbrush" @click="customize">Customize start screen</UButton>
        <p v-if="unclaimed" class="text-sm text-muted" role="status">
            Open a new chat first, then choose <strong>Customize</strong> at the top of it.
        </p>
    </div>
</template>
