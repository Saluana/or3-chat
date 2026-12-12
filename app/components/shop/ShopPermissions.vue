<script setup lang="ts">
import { TRUSTED_PLUGIN_GRANT_DESCRIPTIONS } from '~~/shared/plugins/grant-description';

defineProps<{ permissions: readonly string[]; pendingApproval?: boolean; unavailable?: boolean }>();
const describe = (grant: string) => Object.hasOwn(TRUSTED_PLUGIN_GRANT_DESCRIPTIONS, grant)
    ? TRUSTED_PLUGIN_GRANT_DESCRIPTIONS[grant] : undefined;
</script>

<template>
    <div data-testid="shop-permissions">
        <p v-if="unavailable" class="text-sm text-(--ui-text-muted)">Permission details aren’t available right now.</p>
        <p v-else class="text-sm font-medium">{{ pendingApproval ? 'Requested permissions' : permissions.length ? 'This plugin can' : 'No special permissions' }}</p>
        <ul v-if="!unavailable && permissions.length" class="mt-2 flex flex-col gap-2">
            <li v-for="grant in permissions" :key="grant" class="flex items-start gap-2 text-sm text-(--ui-text-muted)">
                <UIcon :name="pendingApproval ? 'i-lucide-shield' : 'i-lucide-check'" class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                <span v-if="describe(grant)" class="min-w-0">{{ describe(grant) }}</span>
                <code v-else class="min-w-0 rounded bg-(--ui-bg-elevated) px-1 wrap-anywhere">{{ grant }}</code>
            </li>
        </ul>
    </div>
</template>
