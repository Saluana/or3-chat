<script setup lang="ts">
import AppModal from '~/components/ui/AppModal.vue';

defineProps<{ open: boolean }>();
const emit = defineEmits<{ close: [enabled: boolean] }>();
</script>

<template>
    <AppModal :open="open" title="Turn on Agents?" @update:open="!$event && emit('close', false)">
        <p class="text-sm text-muted">Chat with agents on this Mac in your current workspace. You can turn Agents off again in Settings → Experimental.</p>
        <template #footer>
            <UButton color="neutral" variant="outline" @click="emit('close', false)">Cancel</UButton>
            <UButton @click="emit('close', true)">Turn on Agents</UButton>
        </template>
    </AppModal>
</template>
