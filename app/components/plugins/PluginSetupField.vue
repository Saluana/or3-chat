<script setup lang="ts">
import type { SetupFieldPlan } from '~~/shared/plugins/setup/plan';

defineProps<{
    field: Pick<SetupFieldPlan, 'key' | 'label' | 'kind' | 'choices'>;
    value?: string | number | boolean;
    error?: string;
}>();
const emit = defineEmits<{ edit: [value: unknown] }>();
</script>

<template>
    <div class="flex flex-col gap-1">
        <label class="text-xs font-medium" :for="`setup-${field.key}`">
            {{ field.label }}
        </label>
        <USelectMenu
            v-if="field.kind === 'select'"
            :id="`setup-${field.key}`"
            :model-value="value as string"
            :items="(field.choices ?? []).map((choice) => ({ label: choice, value: choice }))"
            value-key="value"
            label-key="label"
            class="w-full"
            :aria-label="field.label"
            @update:model-value="emit('edit', $event)"
        />
        <UCheckbox
            v-else-if="field.kind === 'toggle'"
            :id="`setup-${field.key}`"
            :model-value="Boolean(value)"
            :label="field.label"
            @update:model-value="emit('edit', $event)"
        />
        <UInput
            v-else
            :id="`setup-${field.key}`"
            :model-value="String(value ?? '')"
            :type="field.kind === 'number' ? 'number' : 'text'"
            class="w-full"
            @update:model-value="emit('edit', $event)"
        />
        <p v-if="error" class="text-xs text-[var(--ui-error)]" role="alert">
            {{ error }}
        </p>
    </div>
</template>
