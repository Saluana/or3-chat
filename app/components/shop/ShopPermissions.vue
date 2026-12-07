<script setup lang="ts">
import { TRUSTED_PLUGIN_GRANT_DESCRIPTIONS } from '~~/shared/plugins/grant-description';

defineProps<{ permissions: readonly string[] }>();
const describe = (grant: string) => grant === 'tools.register.client'
    ? 'Add tools the assistant can use in chat.'
    : TRUSTED_PLUGIN_GRANT_DESCRIPTIONS[grant];
</script>

<template>
    <div data-testid="shop-permissions">
        <p class="text-sm font-medium">{{ permissions.length ? 'This plugin can' : 'No special permissions' }}</p>
        <ul v-if="permissions.length" class="mt-2 flex flex-col gap-2">
            <li v-for="grant in permissions" :key="grant" class="flex items-start gap-2 text-sm text-(--ui-text-muted)">
                <UIcon name="i-lucide-check" class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                <span v-if="describe(grant)" class="min-w-0">{{ describe(grant) }}</span>
                <code v-else class="min-w-0 break-all">{{ grant }}</code>
            </li>
        </ul>
    </div>
</template>
