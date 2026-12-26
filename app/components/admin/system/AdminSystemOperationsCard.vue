<template>
    <div class="p-5 rounded-[var(--md-border-radius,var(--md-sys-shape-corner-medium,12px))] border-[length:var(--md-border-width)] border-[var(--md-outline-variant)] bg-[var(--md-surface)]">
        <h3 class="text-lg font-medium mb-1">Restart</h3>
        <div class="space-y-4">
            <p class="text-sm opacity-70">
                People cannot use OR3 for a moment while it restarts. It waits for active work to finish first.
            </p>

            <p v-if="!allowRestart || !canRestart && !busy" class="text-sm">
                This server can’t be restarted from here. Restart it where you host it.
            </p>

            <div class="flex flex-col gap-3">
                <UButton
                    color="neutral"
                    variant="soft"
                    icon="i-heroicons-arrow-path"
                    :disabled="!isOwner || !allowRestart || !canRestart || savedPending"
                    :loading="busy"
                    @click="emit('restart')"
                >
                    Restart server
                </UButton>
                <UButton v-if="savedPending" color="neutral" variant="outline" :disabled="!canRestart" @click="emit('apply-saved')">Apply saved settings and restart</UButton>
                <p v-if="progress" role="status" aria-live="polite" class="text-sm">{{ progress }}</p>
                <UButton v-if="needsAttention" color="neutral" variant="outline" :disabled="!isOwner || busy" @click="emit('reconcile')">Check the restart again</UButton>
                <UButton v-if="canCancel" color="neutral" variant="outline" :disabled="!isOwner" @click="emit('cancel')">Cancel restart</UButton>
                <p v-if="reason === 'background_drain_unsupported'" class="text-sm">Restarting from here is off, because it could interrupt background work in progress.</p>
                <NuxtLink to="/documentation/cloud/operations" class="text-xs underline">Learn about restarts</NuxtLink>
            </div>
        </div>
    </div>
</template>

<script setup lang="ts">
defineProps<{
    isOwner: boolean;
    allowRestart: boolean;
    canRestart: boolean;
    busy: boolean;
    progress: string;
    savedPending: boolean;
    needsAttention: boolean;
    canCancel: boolean;
    reason?: string;
}>();

const emit = defineEmits<{
    (e: 'restart'): void;
    (e: 'apply-saved'): void;
    (e: 'reconcile'): void;
    (e: 'cancel'): void;
}>();
</script>
