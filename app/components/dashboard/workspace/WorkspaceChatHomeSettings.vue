<script setup lang="ts">
import { defineAsyncComponent, ref } from 'vue';

const WorkspaceChatHomeEditor = defineAsyncComponent(
    () => import('~/components/chat/home/WorkspaceChatHomeEditor.vue'),
);
const open = ref(false);
</script>

<template>
    <div class="dashboard-page-frame space-y-3">
        <p class="text-sm text-muted">Choose what members see when they start a new chat.</p>
        <UButton icon="i-lucide-layout-template" @click="open = true">Customize start screen</UButton>
        <WorkspaceChatHomeEditor v-if="open" v-model:open="open" />
    </div>
</template>
